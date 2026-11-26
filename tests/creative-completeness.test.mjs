import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { creativeCompleteness, creativeReviewMarkdown, reviewHash, validateProject } from '../scripts/lib/core.mjs';
import { buildApiPlan } from '../scripts/lib/api-plan.mjs';
import { buildCommander } from '../scripts/lib/commander.mjs';
const fixture = () => JSON.parse(readFileSync(new URL('./fixtures/project-v2.json', import.meta.url)));
const adOf = p => p.campaigns[0].groups[0].ads[0];
const bind = p => { for (const check of Object.values(p.checks)) check.sourceHash = reviewHash(p); return p; };
const sparse = () => {
  const p = fixture(), ad = adOf(p);
  ad.titles = ad.titles.slice(0, 1); ad.texts = ad.texts.slice(0, 1);
  ad.callouts = []; ad.sitelinks = []; ad.displayUrlPath = '';
  delete ad.completenessNotes;
  return bind(p);
};

test('1×1 without extensions cannot pass release with only the old creative check', async () => {
  const p = sparse();
  const result = validateProject(p);
  assert.equal(result.ok, false);
  assert.equal(result.gates.campaignReady, false);
  for (const code of ['titleCoverage', 'textCoverage', 'callouts', 'sitelinks', 'displayUrl']) {
    assert.ok(result.errors.some(e => e.includes(`completenessNotes.${code}`)), code);
  }
  assert.throws(() => buildApiPlan(p), /API-план запрещён/);
  const out = join(mkdtempSync(join(tmpdir(), 'yd-incomplete-')), 'build');
  await assert.rejects(() => buildCommander(p, out), /Сборка запрещена/);
  assert.equal(existsSync(out), false);
});

test('justified limited composition is valid; preparation exposes gaps without release readiness', () => {
  const p = sparse(), ad = adOf(p);
  const preparation = validateProject(p, { requireEvidence: false });
  assert.equal(preparation.ok, true, preparation.errors.join('\n'));
  assert.equal(preparation.gates.campaignReady, false);
  assert.ok(preparation.warnings.length >= 5);
  ad.completenessNotes = Object.fromEntries(creativeCompleteness(ad, 'search').map(({code}) => [code,
    'Синтетический узкий оффер: дополнительных подтверждённых фактов и маршрутов нет.']));
  assert.equal(validateProject(p).ok, false, 'evidence must expire after the decision changes');
  bind(p);
  assert.equal(validateProject(p).ok, true, validateProject(p).errors.join('\n'));
  assert.equal(JSON.stringify(buildApiPlan(p)).includes('completenessNotes'), false, 'local decisions must not leak into API fields');
  ad.completenessNotes.callouts = ' '.repeat(40);
  bind(p);
  assert.equal(validateProject(p).ok, false);
});

test('normalized duplicates cannot be justified as additional variants', () => {
  for (const field of ['titles', 'texts', 'callouts']) {
    const p = fixture(), ad = adOf(p);
    ad[field].push(ad[field][0].toUpperCase() + '!');
    ad.completenessNotes = Object.fromEntries(creativeCompleteness(ad, 'search').map(({code}) => [code, 'Обоснование синтетической ограниченной композиции.']));
    bind(p);
    assert.ok(validateProject(p).errors.some(e => e.includes(field) && e.includes('дубль')), field);
  }
});

test('generic and repeated sitelink descriptions surface, distinct useful descriptions do not', () => {
  const p = fixture(), ad = adOf(p);
  assert.ok(!creativeCompleteness(ad, 'search').some(i => i.code === 'sitelinkDescriptions'));
  ad.sitelinks[0].description = `Посмотреть ${ad.sitelinks[0].title}`;
  bind(p);
  assert.ok(validateProject(p).errors.some(e => e.includes('completenessNotes.sitelinkDescriptions')));
  const review = creativeReviewMarkdown(p);
  assert.ok(review.includes(ad.sitelinks[0].description));
  assert.ok(review.includes(ad.sitelinks[0].href));
  ad.sitelinks[0].description = ad.sitelinks[1].description;
  assert.ok(creativeCompleteness(ad, 'search').some(i => i.code === 'sitelinkDescriptions'));
});

test('media signals depend on placement; absent video never becomes a universal requirement', () => {
  const ad = adOf(fixture());
  assert.ok(!creativeCompleteness(ad, 'search').some(i => i.code === 'images'));
  assert.ok(creativeCompleteness(ad, 'network').some(i => i.code === 'images'));
  ad.imageHashes = ['synthetic-image'];
  assert.ok(!creativeCompleteness(ad, 'network').some(i => i.code === 'images'));
  for (const placement of ['search', 'network']) assert.ok(!creativeCompleteness(ad, placement).some(i => i.code === 'video'));
});
