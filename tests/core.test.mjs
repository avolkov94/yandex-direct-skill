import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyApiPlan } from '../scripts/lib/api-client.mjs';
import { buildApiPlan } from '../scripts/lib/api-plan.mjs';
import { buildCommander, verifyCommanderFile } from '../scripts/lib/commander.mjs';
import { calculateEconomics, creativeReviewMarkdown, negativeRelation, reviewHash, validateProject, withTracking } from '../scripts/lib/core.mjs';
import { auditLanding } from '../scripts/lib/landing.mjs';
import { fetchWordstat, mergeWordstat, semanticSummary } from '../scripts/lib/semantics.mjs';

const fixturePath = new URL('./fixtures/project-v2.json', import.meta.url);
const wordstatPath = new URL('./fixtures/wordstat.json', import.meta.url);
const fixture = () => JSON.parse(readFileSync(fixturePath, 'utf8'));

test('валидный проект v2 проходит release validation', () => {
  const result = validateProject(fixture());
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.equal(result.gates.state, 'campaign_ready');
});

test('blockedBy является фатальной ошибкой', () => {
  const project = fixture();
  project.campaigns[0].blockedBy.push('нет ответа на звонки');
  const result = validateProject(project);
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /блокеры/);
});

test('UTM корректно объединяются с query и hash и не дублируются', () => {
  const first = withTracking('https://example.test/path?a=1#price', 'utm_source=yandex&utm_medium=cpc');
  assert.equal(first, 'https://example.test/path?a=1&utm_source=yandex&utm_medium=cpc#price');
  assert.equal(withTracking(first, 'utm_source=yandex&utm_medium=cpc'), first);
});

test('полное пересечение минус-фразы распознаётся как игнорируемое', () => {
  assert.equal(negativeRelation('купить слона', 'купить розового слона'), 'full_intersection_ignored');
  assert.equal(negativeRelation('купить недорого', 'купить розового слона'), 'none');
});

test('экономика считает три сценария и допуск', () => {
  const result = calculateEconomics(fixture());
  assert.equal(result.errors.length, 0);
  assert.equal(result.directions[0].scenarios.base.maxCPA, 2000);
  assert.equal(result.directions[0].scenarios.base.maxCPC, 100);
  assert.equal(result.directions[0].decision, 'go');
});

test('экономика блокирует unknown и помечает гипотезу/малый бюджет экспериментом', () => {
  const unknown = fixture();
  unknown.economics.directions[0].grossMargin = { status: 'unknown', value: null, source: 'НЕ ЗАПОЛНЕНО', checkedAt: '2026-10-01' };
  assert.equal(calculateEconomics(unknown).directions[0].decision, 'blocked');
  assert.match(calculateEconomics(unknown).errors.join('\n'), /НЕ ЗАПОЛНЕНО/);

  const hypothesis = fixture();
  hypothesis.economics.directions[0].leadToSaleRate = { status: 'hypothesis', value: 0.2, source: 'оценка', checkedAt: '2026-10-01', confirmBy: '50 размеченных лидов CRM' };
  assert.equal(calculateEconomics(hypothesis).directions[0].decision, 'experiment');

  const zero = fixture();
  zero.economics.directions[0].siteConversionRate.value = 0;
  assert.equal(calculateEconomics(zero).directions[0].decision, 'reject');
});

test('Wordstat merge не исключает неоднозначные запросы молча', () => {
  const project = fixture();
  const response = JSON.parse(readFileSync(wordstatPath, 'utf8'));
  const merged = mergeWordstat(project, [{ mask: project.semantics.masks[0], response }]);
  const summary = semanticSummary(merged);
  assert.ok(summary.review.some((item) => item.text === 'как проходит имплантация зубов'));
  assert.equal(merged.semantics.phrases.find((item) => item.text === 'купить имплантацию зубов').decision, 'include');
  assert.equal(merged.semantics.phrases.find((item) => /работа врач/.test(item.text)).decision, 'exclude');
});

test('Wordstat offline воспроизводимо читает тот же кэш без сети', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'yd-wordstat-v2-'));
  const mask = 'имплантация зубов';
  const regions = [213];
  const cacheFile = `${createHash('sha256').update(`${mask}\0${regions.join(',')}`).digest('hex').slice(0, 16)}.json`;
  writeFileSync(join(directory, cacheFile), readFileSync(wordstatPath));
  const first = await fetchWordstat(mask, { regions, cacheDir: directory, offline: true });
  const second = await fetchWordstat(mask, { regions, cacheDir: directory, offline: true });
  assert.deepEqual(first.results, second.results);
  assert.equal(first._cache, true);
  for (const response of [first, second]) {
    const merged = mergeWordstat({ semantics: { phrases: [] } }, [{ mask: { key: 'old', groupKey: 'g' }, response }]);
    assert.ok(merged.semantics.phrases.length > 0);
    assert.ok(merged.semantics.phrases.every((phrase) => phrase.checkedAt === '2026-10-01'));
  }
});

test('Wordstat source date survives merge, persistence and a later response without changing accepted phrases', () => {
  const mask = { key: 'date', groupKey: 'g' };
  const response = (fetchedAt, phrase) => ({ fetchedAt, results: [{ phrase, count: 7 }], associations: [], _cachePath: 'synthetic' });
  let project = { semantics: { phrases: [] } };
  project = mergeWordstat(project, [{ mask, response: response('2001-02-03T23:59:59Z', 'купить старый пример') }]);
  assert.equal(project.semantics.phrases[0].checkedAt, '2001-02-03');
  project.semantics.phrases[0].reason = 'ручное решение';
  const accepted = structuredClone(project.semantics.phrases[0]);
  project = JSON.parse(JSON.stringify(project));
  project = mergeWordstat(project, [{ mask, response: response('2025-11-19T00:30:00+03:00', 'купить новый пример') },
    { mask, response: response('2025-11-19T12:30:00+03:00', 'купить старый пример') }]);
  assert.equal(project.semantics.phrases.find((p) => p.text === 'купить новый пример').checkedAt, '2025-11-19');
  assert.deepEqual(project.semantics.phrases.find((p) => p.text === accepted.text), accepted);
});

test('Wordstat rejects unknown, impossible, ambiguous and future source dates with explicit recovery', () => {
  for (const fetchedAt of [undefined, null, '', 0, {}, 'yesterday', '2025-02-30T00:00:00Z',
    '2025-13-01T00:00:00Z', '2025-01-01T24:00:00Z', '2025-01-01T12:00:00',
    '2025-01-01', '2025-01-01T12:00:00+24:00', '2999-01-01T00:00:00Z']) {
    const project = { semantics: { phrases: [] } };
    const before = structuredClone(project);
    assert.throws(() => mergeWordstat(project, [{ mask: { key: 'bad' }, response: {
      fetchedAt, results: [{ phrase: 'купить пример', count: 7 }], associations: [], _cachePath: 'synthetic-bad',
    } }]), /Wordstat.*fetchedAt.*источник.*--refresh/);
    assert.deepEqual(project, before);
  }
  const project = mergeWordstat({ semantics: { phrases: [] } }, [{ mask: { key: 'leap' }, response: {
    fetchedAt: '2024-02-29T00:00:00.000Z', results: [{ phrase: 'купить пример', count: 7 }], associations: [],
  } }]);
  assert.equal(project.semantics.phrases[0].checkedAt, '2024-02-29');
});

test('Wordstat explicit refresh dates a fresh synthetic response; offline cache keeps its source date', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'yd-wordstat-source-date-'));
  const mask = { key: 'fresh', text: 'купить пример', groupKey: 'g' };
  const cacheFile = `${createHash('sha256').update(`${mask.text}\0`).digest('hex').slice(0, 16)}.json`;
  writeFileSync(join(directory, cacheFile), JSON.stringify({
    fetchedAt: '2001-02-03T23:59:59Z', results: [{ phrase: mask.text, count: 1 }], associations: [],
  }));
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.YC_API_KEY;
  let requests = 0;
  try {
    process.env.YC_API_KEY = 'synthetic-test-key';
    globalThis.fetch = async () => {
      requests += 1;
      return { ok: true, json: async () => ({ results: [{ phrase: mask.text, count: 8 }] }) };
    };
    const started = Date.now();
    const fresh = await fetchWordstat(mask.text, { cacheDir: directory, refresh: true });
    assert.ok(Date.parse(fresh.fetchedAt) >= started && Date.parse(fresh.fetchedAt) <= Date.now());
    assert.equal(fresh._cache, false);
    const cached = await fetchWordstat(mask.text, { cacheDir: directory, offline: true });
    assert.equal(cached._cache, true);
    assert.equal(cached.fetchedAt, fresh.fetchedAt);
    assert.equal(requests, 1);
    for (const response of [fresh, cached]) {
      assert.equal(response.results[0].count, 8);
      const merged = mergeWordstat({ semantics: { phrases: [] } }, [{ mask, response }]);
      assert.equal(merged.semantics.phrases[0].checkedAt, fresh.fetchedAt.slice(0, 10));
    }
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.YC_API_KEY;
    else process.env.YC_API_KEY = previousKey;
  }
});

test('operator negative intersection remains a warning and does not claim server matching', () => {
  const project = fixture();
  const group = project.campaigns[0].groups[0];
  group.keywords = ['билеты [москва париж]'];
  group.negativeKeywords = ['[париж москва]'];
  project.semantics.phrases.push({ ...project.semantics.phrases[0], text: group.keywords[0], groupKey: group.key, decision: 'include' });
  for (const check of Object.values(project.checks)) check.sourceHash = reviewHash(project);
  const result = validateProject(project);
  assert.equal(result.ok, true, result.errors.join('\n'));
  const warnings = result.warnings.filter((w) => w.includes('минус «[париж москва]»'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /лексическ.*эвристик/);
  assert.match(warnings[0], /оператор.*сервер/);
  assert.doesNotMatch(warnings[0], /будет проигнорирован/);
  assert.equal(negativeRelation('[париж москва]', group.keywords[0]), 'full_intersection_ignored');
});

test('semantic summary выявляет межгрупповое пересечение и предлагает кросс-минус', () => {
  const project = fixture();
  project.semantics.phrases.push({
    text: 'имплантация зубов цена под ключ', maskKey: 'implant-mask', count: 20,
    source: 'fixture', checkedAt: '2026-10-01', intent: 'commercial', decision: 'include',
    reason: 'отдельный оффер', groupKey: 'implant-turnkey',
  });
  const summary = semanticSummary(project);
  assert.deepEqual(summary.crossGroupOverlaps[0], {
    broadPhrase: 'имплантация зубов цена', broadGroupKey: 'implant-price',
    narrowPhrase: 'имплантация зубов цена под ключ', narrowGroupKey: 'implant-turnkey',
    suggestedNegative: 'под ключ', action: 'review_cross_negative',
  });
});

test('creative review перечисляет все комбинации заголовков и текстов', () => {
  const markdown = creativeReviewMarkdown(fixture());
  assert.equal((markdown.match(/\[ \] approve/g) ?? []).length, 6);
  assert.match(markdown, /Имплантация зубов в Москве/);
});

test('Commander build содержит официальный каркас и три вкладки', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yd-v2-'));
  const manifest = await buildCommander(fixture(), dir);
  assert.equal(manifest.files.length, 1);
  const checked = verifyCommanderFile(join(dir, manifest.files[0].path));
  assert.equal(checked.ok, true, checked.errors.join('\n'));
  assert.deepEqual(checked.workbook.sheets.map((item) => item.name), ['Тексты', 'Регионы', 'Словарь значений полей']);
});

test('опасный сценарий не создаёт build-каталог', async () => {
  const project = fixture();
  project.measurement.goals[0].verified = false;
  const root = mkdtempSync(join(tmpdir(), 'yd-blocked-v2-'));
  const output = join(root, 'must-not-exist');
  await assert.rejects(() => buildCommander(project, output), /Сборка запрещена/);
  assert.equal(existsSync(output), false);
});

test('landing audit проходит редирект и подтверждает сохранение меток', async (context) => {
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/start') {
      response.writeHead(302, { Location: `/final?${url.searchParams}` });
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<html><title>Тест</title><form></form><a href="tel:+70000000000">Позвонить</a></html>');
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  context.after(() => new Promise((resolvePromise) => server.close(resolvePromise)));
  const port = server.address().port;
  const project = fixture();
  project.landing.baseUrl = `http://127.0.0.1:${port}/`;
  project.landing.allowedHosts = ['127.0.0.1'];
  project.landing.testPaths = ['/start'];
  const result = await auditLanding(project, { allowPrivate: true });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.equal(result.pages[0].trackingPreserved, true);
  assert.equal(result.pages[0].redirects.length, 1);
});

test('API plan детерминирован и не содержит moderate/resume', () => {
  const one = buildApiPlan(fixture());
  const two = buildApiPlan(fixture());
  assert.equal(one.planHash, two.planHash);
  assert.ok(one.operations.length > 0);
  assert.equal(one.operations.some((item) => ['moderate', 'resume'].includes(item.method)), false);
  const auto = one.operations.find((item) => item.key.startsWith('autotargeting:'));
  assert.equal(auto.params.Keywords[0].Keyword, '---autotargeting');
  assert.equal(auto.params.Keywords[0].AutotargetingSettings.Categories.Exact, 'YES');
  assert.equal(auto.params.Keywords[0].AutotargetingSettings.Categories.Broader, 'NO');
  assert.match(one.manualChecksBeforeProductionRelease.join('\n'), /Автоприменение/);
});

test('API apply возобновляется из checkpoint и проверяет созданное read-back', async () => {
  const plan = buildApiPlan(fixture());
  const dir = mkdtempSync(join(tmpdir(), 'yd-api-v2-'));
  const planPath = join(dir, 'api-plan.json');
  const objects = { campaigns: [], adgroups: [], keywords: [], ads: [], sitelinks: [], adextensions: [] };
  let nextId = 100;
  let addCalls = 0;
  const keyByService = { campaigns: 'Campaigns', adgroups: 'AdGroups', keywords: 'Keywords', ads: 'Ads', sitelinks: 'SitelinkSets', adextensions: 'AdExtensions' };
  const mockRequest = async (service, method, params) => {
    if (method === 'add') {
      addCalls += 1;
      const source = params[keyByService[service]][0];
      const id = nextId += 1;
      const stored = { Id: id, ...source };
      if (service === 'ads') stored.Type = 'RESPONSIVE_AD';
      objects[service].push(stored);
      return { result: { AddResults: [{ Id: id }] } };
    }
    const ids = new Set(params.SelectionCriteria.Ids.map(Number));
    const responseKey = { campaigns: 'Campaigns', adgroups: 'AdGroups', keywords: 'Keywords', ads: 'Ads', sitelinks: 'SitelinksSets', adextensions: 'AdExtensions' }[service];
    const rows = objects[service].filter((item) => ids.has(item.Id)).map((item) => {
      if (service !== 'ads') return item;
      return { ...item, ResponsiveAd: {
        ...item.ResponsiveAd,
        AdExtensions: (item.ResponsiveAd.AdExtensionIds ?? []).map((AdExtensionId) => ({ AdExtensionId })),
        Titles: item.ResponsiveAd.Titles.map((Title) => ({ Title })),
        Texts: item.ResponsiveAd.Texts.map((Text) => ({ Text })),
      } };
    });
    return { result: { [responseKey]: rows } };
  };
  const options = { planPath, environment: 'sandbox', requestImpl: mockRequest };
  const first = await applyApiPlan(plan, options);
  assert.equal(first.readBack.campaigns.count, 1);
  assert.equal(first.readBack.keywords.count, 3);
  assert.ok(first.verifiedAt);
  const callsAfterFirst = addCalls;
  await applyApiPlan(plan, options);
  assert.equal(addCalls, callsAfterFirst, 'повторный apply не должен создавать дубли');
});

test('API add search включает SearchResults вместе с DynamicPlaces; network выключает Search', () => {
  const search = buildApiPlan(fixture()).operations.find((item) => item.service === 'campaigns' && item.method === 'add')
    .params.Campaigns[0].UnifiedCampaign.BiddingStrategy;
  assert.equal(search.Search.PlacementTypes.SearchResults, 'YES');
  assert.equal(search.Search.PlacementTypes.DynamicPlaces, 'YES');
  assert.equal(search.Network.BiddingStrategyType, 'SERVING_OFF');
  const project = fixture();
  project.campaigns[0].placements = 'network';
  project.campaigns[0].groups[0].ads[0].imageHashes = ['synthetic-network-image'];
  // Rebind only synthetic fixture evidence to this synthetic placement variant.
  for (const check of Object.values(project.checks)) check.sourceHash = reviewHash(project);
  const network = buildApiPlan(project).operations.find((item) => item.service === 'campaigns' && item.method === 'add')
    .params.Campaigns[0].UnifiedCampaign.BiddingStrategy;
  assert.deepEqual(network.Search, { BiddingStrategyType: 'SERVING_OFF' });
  assert.notEqual(network.Network.BiddingStrategyType, 'SERVING_OFF');
});
