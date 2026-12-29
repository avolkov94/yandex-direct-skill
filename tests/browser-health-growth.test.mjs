import test from 'node:test';
import assert from 'node:assert/strict';
import {healthAudit} from '../scripts/lib/browser-health.mjs';
import {searchOpportunities} from '../scripts/lib/browser-growth.mjs';
const policy={goalId:'10',targetCpa:100,minClicks:5,minImpressions:10,conversionLagDays:2,maxCpaRatio:1.5,trafficDropRatio:0.25,cpaIncreaseRatio:1.5,minHistoricalConversions:2,positionDrop:0.5};
const scope={campaignIds:['1','2','3'],network:'search'};
const row=(rowId,campaignId,extra={})=>({rowId,campaignId,impressions:100,clicks:20,cost:300,goals:{'10':4},network:'search',...extra});
function exportRows(rows,{grain='campaign',from='2026-12-10',to='2026-12-16',asOf='2026-12-22T09:00:00+03:00',complete=true,sourceScope=scope,...rest}={}){return {schemaVersion:1,accountLogin:'synthetic',period:{from,to},asOf,timezone:'Europe/Moscow',attribution:'LC',goalIds:['10'],currency:'RUB',vat:'included',source:{type:'browser_export',evidence:'synthetic.tsv',complete,grain,scope:sourceScope},rows,...rest};}
const entity=(type,id,campaignId,fields,extra={})=>({type,id,campaignId,fields,...extra});
function snapshot(entities={}){return {accountLogin:'synthetic',evidence:'synthetic-snapshot.json',capturedAt:'2026-12-22T08:30:00+03:00',entities:{'campaign:1':entity('campaign',1,1,{status:'active',goals:[10],counterIds:[123]}),'campaign:2':entity('campaign',2,2,{status:'archived',goals:[10],counterIds:[123]}),'campaign:3':entity('campaign',3,3,{status:'active',goals:[],counterIds:[]}),...entities}};}
const codes=r=>r.findings.map(x=>x.code);

test('current active spend with recorded zero is distinct from unknown and archived historical spend',()=>{
  const d=exportRows([row('a','1',{goals:{'10':0}}),row('b','2',{goals:{'10':0}}),row('c','3',{goals:{'10':null}})]);
  const x=healthAudit(d,snapshot(),policy);
  assert.equal(x.status,'ok'); assert.equal(x.totals.goalResults,null); assert.equal(x.automaticChanges,false);
  assert.deepEqual(x.findings.filter(f=>f.code==='zero_recorded_goal_after_spend').map(f=>f.scope.campaignId),['1']);
  assert.deepEqual(x.findings.filter(f=>f.code==='historical_inactive_spend').map(f=>f.scope.campaignId),['2']);
  assert.ok(codes(x).includes('spend_conversion_unknown')); assert.ok(codes(x).includes('tracking_configuration_review'));
});
test('duplicate row and duplicate grain keys rejected, malformed input rejected',()=>{
  assert.throws(()=>healthAudit(exportRows([row('a','1'),row('a','2')]),snapshot(),policy),/Duplicate row ID/);
  assert.throws(()=>healthAudit(exportRows([row('a','1'),row('b','1')]),snapshot(),policy),/Duplicate grain key/);
  assert.throws(()=>healthAudit(exportRows([row('a','1',{cost:-1})]),snapshot(),policy),/Invalid cost/);
  assert.throws(()=>healthAudit(exportRows([row('a','1')],{to:'2026-12-32'}),snapshot(),policy),/Invalid calendar date/);
  assert.throws(()=>healthAudit(exportRows([row('a','1')]),{...snapshot(),accountLogin:'another'},policy),/Snapshot account/);
});
test('incomplete export and open or immature period never create zero/CPA optimization flags',()=>{
  const rows=[row('a','1',{goals:{'10':0}})];
  for(const d of [exportRows(rows,{complete:false}),exportRows(rows,{to:'2026-12-22'}),exportRows(rows,{to:'2026-12-21'})]){
    const x=healthAudit(d,snapshot(),policy);assert.ok(!codes(x).includes('zero_recorded_goal_after_spend'));
  }
  assert.ok(codes(healthAudit(exportRows(rows,{to:'2026-12-21'}),snapshot(),policy)).includes('conversion_lag'));
});
test('unknown snapshot group state still reports explicit low serving/moderation evidence; no automatic changes',()=>{
  const d=exportRows([row('q','1',{groupId:'5',goals:{'10':null}})],{grain:'group',sourceScope:{campaignIds:['1'],groupIds:['5'],network:'search'}});
  const x=healthAudit(d,snapshot({'group:5':entity('group',5,1,{status:'eligible',servingStatus:'RARELY_SERVED',moderationStatus:'rejected'})}),policy);
  assert.ok(codes(x).includes('rarely_served'));assert.ok(codes(x).includes('moderation_rejection'));assert.ok(codes(x).includes('state_unknown'));
  assert.equal(x.slices.find(s=>s.scope.kind==='group').state,'unknown');assert.equal(x.automaticChanges,false);
});
test('explicitly scoped absent row stays null, does not diagnose others outside filtered scope',()=>{
  const d=exportRows([],{sourceScope:{campaignIds:['1'],network:'search'}});
  const x=healthAudit(d,snapshot(),policy);
  assert.equal(x.status,'partial');assert.equal(x.slices.length,1);assert.equal(x.totals.cost,null);assert.ok(codes(x).includes('no_export_row'));
});
test('period comparison requires same account, attribution, VAT, goals, grain, scope, maturity and no overlap',()=>{
  const recent=exportRows([row('a','1')]);const hist=exportRows([row('b','1')],{from:'2026-12-03',to:'2026-12-09'});
  for(const bad of [{...hist,accountLogin:'other'},{...hist,vat:'excluded'},{...hist,attribution:'AUTO'},{...hist,source:{...hist.source,scope:{campaignIds:['1']}}},{...hist,source:{...hist.source,scope:undefined}},{...hist,source:{...hist.source,complete:false}},{...hist,period:{from:'2026-12-08',to:'2026-12-14'}}]) {
    assert.equal(healthAudit(recent,snapshot(),policy,bad).comparison.status,'blocked');
  }
});
test('ratio of sums, not average ratios, and only comparable alerts',()=>{
  const d=exportRows([row('a','1',{groupId:'5',impressions:10,clicks:5,cost:100,goals:{'10':1}}),row('b','1',{groupId:'6',impressions:90,clicks:18,cost:400,goals:{'10':2}})],{grain:'group'});
  const before=exportRows([row('c','1',{groupId:'5',impressions:100,clicks:20,cost:100,goals:{'10':4}}),row('d','1',{groupId:'6',impressions:100,clicks:20,cost:100,goals:{'10':4}})],{grain:'group',from:'2026-12-03',to:'2026-12-09'});
  const x=healthAudit(d,snapshot(),policy,before);
  assert.equal(x.comparison.status,'comparable');assert.equal(x.totals.cpa,500/3);assert.equal(x.totals.ctr,23/100);
  assert.ok(codes(x).includes('cpa_above_agreed_limit'));assert.ok(codes(x).includes('observed_cpa_increase'));assert.ok(codes(x).includes('observed_impression_drop'));
  const c=x.slices.find(s=>s.scope.kind==='campaign'&&s.scope.campaignId==='1');assert.equal(c.delta.impressions.relative,-0.5); assert.equal(c.previous.cpa,25);
});
test('stale status cannot drive current campaign recommendations',()=>{
  const d=exportRows([row('a','1',{goals:{'10':0}})]);
  const x=healthAudit(d,{...snapshot(),capturedAt:'2026-12-15T08:00:00+03:00'},policy);
  assert.equal(x.status,'partial');assert.ok(codes(x).includes('snapshot_stale'));assert.ok(!codes(x).includes('zero_recorded_goal_after_spend'));
});
const query=(rowId,extra={})=>row(rowId,'1',{groupId:'5',criterionId:'7',criterionType:'keyword',query:'synthetic query',avgImpressionPosition:2,...extra});
const hist=(rows,opts={})=>exportRows(rows,{grain:'query',from:'2026-09-10',to:'2026-11-30',...opts});
const rec=(rows,opts={})=>exportRows(rows,{grain:'query',from:'2026-12-01',to:'2026-12-14',...opts});

test('growth joins exact condition/query, history CPA, position drop; premium share only condition scope',()=>{
  const h=hist([query('h')]);const r=rec([query('r',{avgImpressionPosition:4})]);
  const p=rec([row('p','1',{groupId:'5',criterionId:'7',criterionType:'keyword',premiumImpressions:30})],{grain:'criterion'});
  const x=searchOpportunities(h,r,policy,p);
  assert.equal(x.status,'ok');assert.equal(x.candidates.length,1);const c=x.candidates[0];
  assert.equal(c.positionDelta,2);assert.equal(c.history.cpa,75);assert.equal(c.conditionPremium.premiumShare,0.3);assert.equal(c.conditionPremium.scope,'condition_not_query');
  assert.ok(c.caveats.includes('current_budget_and_strategy_not_verified'));assert.equal(x.automaticChanges,false);
});
test('absent recent row is not zero; changed criterion/group never matches same query text',()=>{
  const h=hist([query('h')]);const r=rec([query('r',{groupId:'6',avgImpressionPosition:4})]);
  const x=searchOpportunities(h,r,policy);assert.equal(x.candidates.length,0);assert.ok(x.observations.find(o=>o.status==='recent_row_absent'&&o.recent===null));assert.ok(x.observations.find(o=>o.status==='historical_row_absent'&&o.history===null));
});
test('missing stable IDs/incomplete scope/incompatible metadata or nonsearch blocks growth',()=>{
  const h=hist([query('h')]);
  for(const r of [rec([query('r',{criterionId:undefined})]),rec([query('r')],{sourceScope:{campaignIds:['2'],network:'search'}}),rec([query('r')],{complete:false}),rec([query('r')],{vat:'excluded'}),rec([query('r',{network:'network'})]),rec([query('r')],{asOf:'2026-12-14T08:00:00+03:00'})]){
    assert.equal(searchOpportunities(h,r,policy).status,'blocked');
  }
  assert.throws(()=>searchOpportunities(hist([query('h'),query('dup')]),rec([query('r')]),policy),/Duplicate grain key/);
});
test('historical unknown/zero/expensive/immature and missing position do not create opportunities',()=>{
  const r=rec([query('r',{avgImpressionPosition:4})]);
  for(const extra of [{goals:{'10':null}},{goals:{'10':0}},{cost:1000},{avgImpressionPosition:undefined}])assert.equal(searchOpportunities(hist([query('h',extra)]),r,policy).candidates.length,0);
  const immature=hist([query('h')],{asOf:'2026-12-01T10:00:00+03:00'});
  assert.equal(searchOpportunities(immature,r,policy).status,'blocked');
  assert.equal(searchOpportunities(hist([query('h')]),rec([query('r',{avgImpressionPosition:1})]),policy).candidates.length,0);
  assert.equal(searchOpportunities(hist([query('h')]),r,{...policy,positionDrop:undefined}).candidates.length,0);
});
test('recent unknown/lag guarded and mismatched condition positions never attached',()=>{
  const h=hist([query('h')]);const r=rec([query('r',{avgImpressionPosition:4,goals:{'10':null}})],{asOf:'2026-12-15T08:00:00+03:00'});
  const p=rec([row('p','1',{groupId:'5',criterionId:'7',criterionType:'keyword',premiumImpressions:30})],{grain:'criterion',sourceScope:{campaignIds:['9'],network:'search'}});
  const x=searchOpportunities(h,r,policy,p);
  assert.equal(x.candidates.length,1);assert.ok(x.candidates[0].caveats.includes('recent_conversion_lag'));assert.ok(x.candidates[0].caveats.includes('recent_selected_goal_unknown'));assert.equal(x.positions.status,'blocked');assert.equal(x.candidates[0].conditionPremium,null);
});
