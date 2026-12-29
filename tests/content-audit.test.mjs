import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshotCoverage } from '../scripts/lib/content-audit.mjs';
import { creativePreview } from '../scripts/lib/creative-preview.mjs';

const cli = fileURLToPath(new URL('../scripts/yd.mjs', import.meta.url));
const ad = { href:'https://demo.example/item?utm_source=direct', titles:['От 1 200 ₽'], texts:['Акция до 12.12'], callouts:[], imageHashes:['asset'], sitelinks:[{ title:'От 900 ₽', description:'', href:'/other' }] };
const entities = { 'campaign:1':{type:'campaign',id:1,campaignId:1,fields:{budget:0,strategy:'manual',goals:[],schedule:'24/7',status:'paused',regions:[213],placements:['search'],autoRecommendations:false}} };
for (const [id, regions] of [[10,[213]],[11,[2]],[12,[2]]]) entities['ad:'+id] = {type:'ad',id,campaignId:1,fields:{...ad,regions}};
entities['ad:12'].fields.sitelinks = [456];
const before = {accountLogin:'demo',capturedAt:'2026-12-09T12:00:00Z',evidence:'raw.json',entities};
const inventory = {accountLogin:'demo',entities:[...Object.keys(entities),'ad:13'],evidence:'ids.csv'};

test('CLI follows regional copies, missing ads, unresolved extensions, pictures and linked destinations', t => {
  const dir = mkdtempSync(join(tmpdir(),'yd-audit-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const facts = {accountLogin:'demo', pages:[213,2].flatMap(regionId=>['item','other'].map(path=>({
    url:'https://demo.example/'+path, regionId, evidence:'capture.png', checkedAt:before.capturedAt,
    availablePricesRub:path==='other'?[900]:regionId===213?[1200,1600]:[1350], promoEnds:['12.12'], product:'A',
    images:regionId===213?{asset:{observedProduct:'B',caption:'От 800 ₽'}}:{}
  })))};
  for (const [name,value] of Object.entries({before,inventory,facts})) writeFileSync(join(dir,name),JSON.stringify(value));
  const run = (...args)=>execFileSync(process.execPath,[cli,...args],{cwd:dir});
  run('snapshot-coverage','before','--inventory','inventory','--out','snapshot');
  run('offer-audit','snapshot','--facts','facts','--out','audit');
  const { findings, snapshotGaps } = JSON.parse(readFileSync(join(dir,'audit')));
  assert.deepEqual(snapshotGaps.map(g=>[g.key,g.field]),[['ad:12','sitelinks'],['ad:13',undefined]]);
  const rows = field=>findings.filter(r=>r.field===field);
  assert.deepEqual(rows('titles[0]').map(r=>[r.adId,r.status]),[[10,'match'],[11,'mismatch'],[12,'mismatch']]);
  assert.ok(rows('texts[0]').every(r=>r.status==='match'));
  assert.deepEqual(rows('image:asset').map(r=>r.status),['mismatch','mismatch','unverified','unverified']);
  assert.deepEqual(rows('sitelinks[0].title').map(r=>r.status),['match','match']);
  assert.throws(()=>snapshotCoverage(before,{...inventory,accountLogin:'another'}));
});

test('preview escapes copy, includes all elements and identifies an unavailable picture',()=>{
  const project = JSON.parse(readFileSync(new URL('./fixtures/project-v2.json',import.meta.url)));
  const first = project.campaigns[0].groups[0].ads[0];
  first.titles[0]='<b>Цена</b>';
  first.imageHashes=['old-hash'];
  const html = creativePreview(project);
  assert.ok(html.includes('&lt;b&gt;Цена&lt;/b&gt;'));
  for (const field of ['titles[0]','texts[0]','sitelinks[0].description','callouts[0]','image:old-hash']) assert.ok(html.includes('data-field="'+field+'"'));
  assert.match(html,/old-hash · файл отсутствует/);
});
