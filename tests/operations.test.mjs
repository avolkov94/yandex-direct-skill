import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hashObject } from '../scripts/lib/core.mjs';
import { buildChangePlan, verifyChange, verifyOfflineEvidence } from '../scripts/lib/operations.mjs';
import { buildReports } from '../scripts/lib/report.mjs';

const at = '2026-10-13T10:00:00+03:00';
function before() {
  return { accountLogin: 'test-account', counterIds: [123], capturedAt: at, evidence: 'synthetic-export', entities: {
    'campaign:456': { type: 'campaign', id: 456, campaignId: 456, fields: {
      budget: 5000, strategy: 'maximum_conversions', goals: [789], schedule: '24/7', status: 'paused',
      regions: [39], placements: ['search'], autoRecommendations: false, negativeKeywords: ['вакансии'],
    } },
    'ad:555': { type: 'ad', id: 555, campaignId: 456, fields: { href: 'https://example.com/old', titles: ['Title'] } },
  } };
}
const request = () => ({ accountLogin: 'test-account', owner: 'test', reason: 'test URL correction', changes: [{entityKey: 'ad:555', field: 'href', value: 'https://example.com/new'}] });
function changed() { const b = before(); b.capturedAt = '2026-10-13T10:05:00+03:00'; b.entities['ad:555'].fields.href = 'https://example.com/new'; return b; }
const plan = () => buildChangePlan(before(), request(), { now: at });

test('точечный план сохраняет old/new и проверяет полное окружение', () => {
  const p = plan();
  assert.equal(p.changes[0].before, 'https://example.com/old');
  assert.equal(verifyChange(before(), p, changed()).ok, true);
  const a = changed(); a.entities['campaign:456'].fields.budget = 9000;
  const check = verifyChange(before(), p, a);
  assert.equal(check.ok, false); assert.match(check.errors.join(' '), /budget/);
});
test('план отвергает другой аккаунт, старый снимок, неполный контроль и повтор поля', () => {
  assert.throws(() => buildChangePlan(before(), {...request(), accountLogin:'other'}, {now:at}), /аккаунт/);
  assert.throws(() => buildChangePlan(before(), request(), {now:'2026-10-15T10:00:00Z'}), /24/);
  const b = before(); delete b.entities['campaign:456'].fields.goals;
  assert.throws(() => buildChangePlan(b, request(), {now:at}), /goals/);
  const r=request(); r.changes.push(r.changes[0]);
  assert.throws(() => buildChangePlan(before(), r, {now:at}), /повтор/);
});
test('подмена плана, after другого счётчика и устаревший readback отклоняются', () => {
  const p = plan(); p.changes[0].after='https://example.com/tampered';
  assert.throws(() => verifyChange(before(), p, changed()), /hash/);
  const a=changed(); a.counterIds=[999];
  assert.throws(() => verifyChange(before(), plan(), a), /счётчик/);
  a.counterIds=[123]; a.capturedAt='2026-10-12T10:00:00Z';
  assert.throws(() => verifyChange(before(), plan(), a), /старше/);
});
test('удаление и добавление объектов и соседних полей выявляются', () => {
  for(const mutate of [a => delete a.entities['ad:555'], a => delete a.entities['ad:555'].fields.titles,
    a => a.entities['ad:555'].fields.surprise=true]) {
    const a=changed(); mutate(a); assert.equal(verifyChange(before(), plan(), a).ok, false);
  }
});

function offline() {
  const batch={counterId:123,batchId:'test',preparedAt:at,evidence:'synthetic-crm',events:[
    {id:'event1',target:'qualified_lead',stage:'qualified_lead',dateTime:1791800000,identifier:{type:'ClientId',value:'1234567890123456789'},evidence:'synthetic-confirmation'},
    {id:'event2',target:'sale',stage:'sale',dateTime:1791800010,identifier:{type:'ClientId',value:'1234567890123456789'},evidence:'synthetic-payment',price:1000,currency:'RUB'},
  ]};
  const batchHash=hashObject(batch);
  return {batch,receipt:{counterId:123,batchHash,uploadId:'test-upload',uploadedAt:'2026-10-13T10:10:00+03:00',processingStatus:'processed',evidence:'synthetic-receipt'},
    matching:{counterId:123,batchHash,checkedAt:'2026-10-13T13:00:00+03:00',evidence:'synthetic-report',rows:[{eventId:'event1',status:'matched'},{eventId:'event2',status:'matched'}]}};
}
test('офлайн подготовка, обработка и привязка — разные стадии без идентификаторов в результате', () => {
  const o=offline();
  assert.equal(verifyOfflineEvidence({batch:o.batch}).status,'prepared');
  assert.equal(verifyOfflineEvidence({batch:o.batch,receipt:o.receipt}).status,'processed_unverified');
  const result=verifyOfflineEvidence(o); assert.equal(result.status,'matched'); assert.equal(result.matched,2);
  assert.ok(!JSON.stringify(result).includes('1234567890123456789'));
});
test('частичная привязка и ожидание не выдаются за полный успех', () => {
  const o=offline(); o.matching.rows[1]={eventId:'event2',status:'unmatched',reason:'visit not found'};
  assert.equal(verifyOfflineEvidence(o).status,'partially_matched');
  o.matching.rows=o.matching.rows.map(r=>({...r,status:'pending',reason:'not available yet'}));
  assert.equal(verifyOfflineEvidence(o).status,'matching_pending');
  o.receipt.processingStatus='pending';
  assert.throws(()=>verifyOfflineEvidence(o), /после обработки/);
  delete o.matching; assert.equal(verifyOfflineEvidence(o).status,'uploaded_pending');
});
test('чужой пакет/счётчик, неполный отчёт и ложная хронология отклоняются', () => {
  for(const mutate of [o=>o.receipt.counterId=999,o=>o.receipt.batchHash='wrong',o=>o.matching.rows.pop(),
    o=>o.matching.rows[1].eventId='unknown',o=>o.matching.checkedAt='2026-10-12T10:00:00Z']) {
    const o=offline();mutate(o);assert.throws(()=>verifyOfflineEvidence(o));
  }
});
test('дубли, числовые идентификаторы и будущие относительно подготовки события отклоняются', () => {
  for(const mutate of [o=>o.batch.events.push({...o.batch.events[0],id:'duplicate'}),o=>o.batch.events[0].identifier.value=123,
    o=>o.batch.events[0].dateTime=Date.parse(at)/1000+1]) {
    const o=offline();mutate(o);assert.throws(()=>verifyOfflineEvidence({batch:o.batch}));
  }
});
test('отчёт не доверяет boolean и сохраняет только сводку согласованных свидетельств', () => {
  const p=JSON.parse(readFileSync(new URL('fixtures/project-v2.json',import.meta.url),'utf8'));
  const legacy=buildReports(p,{offlineConversionsUploaded:true});
  assert.match(legacy.internal,/одиночный флаг/); assert.equal(legacy.context.offlineConversions,null);
  p.measurement.counterIds=[123];
  const r=buildReports(p,{offlineConversionEvidence:offline()});
  assert.equal(r.context.offlineConversions.status,'matched');
  p.measurement.counterIds=[999];
  assert.throws(()=>buildReports(p,{offlineConversionEvidence:offline()}),/другому счётчику/);
});
