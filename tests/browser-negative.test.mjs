import test from 'node:test';
import assert from 'node:assert/strict';
import {negativeImpact} from '../scripts/lib/browser-negative.mjs';

const login='synthetic';
const dataset=()=>({schemaVersion:1,accountLogin:login,period:{from:'2026-12-01',to:'2026-12-20'},
  asOf:'2026-12-28T10:00:00+03:00',timezone:'Europe/Moscow',attribution:'AUTO',goalIds:['101','102'],
  currency:'RUB',vat:'included',source:{type:'browser_export',evidence:'synthetic-query.tsv',complete:true,grain:'query'},
  rows:[
    {rowId:'r1',campaignId:1,groupId:11,criterionType:'keyword',criterionId:111,query:'ремонт недорого',impressions:100,clicks:10,cost:300,goals:{'101':0,'102':0}},
    {rowId:'r2',campaignId:1,groupId:11,criterionType:'autotargeting',query:'ремонт недорого сегодня',impressions:150,clicks:11,cost:350,goals:{'101':0,'102':0}},
    {rowId:'r3',campaignId:1,groupId:11,criterionType:'keyword',criterionId:112,query:'ремонт недорого заказать',impressions:50,clicks:5,cost:450,goals:{'101':0.5,'102':1}},
    {rowId:'r4',campaignId:1,groupId:12,criterionType:'autotargeting',query:'ремонт недорого',impressions:20,clicks:0,cost:0,goals:{'101':0,'102':null}},
    {rowId:'r5',campaignId:1,groupId:12,criterionType:'autotargeting',query:'ремонт недорого',impressions:25,clicks:0,cost:0,goals:{'101':0,'102':0}},
    {rowId:'r6',campaignId:2,groupId:21,criterionType:'autotargeting',query:'ремонт недорого',impressions:70,clicks:7,cost:700,goals:{'101':0,'102':0}},
    {rowId:'r7',campaignId:1,groupId:11,criterionType:'unknown',query:'недорого',impressions:2,clicks:0,cost:0,goals:{'101':0,'102':0}},
    {rowId:'r8',campaignId:1,groupId:12,criterionType:'autotargeting',query:'ремонт',impressions:4,clicks:0,cost:0,goals:{'101':0,'102':0}},
  ]});
const snapshot=()=>({
  accountLogin:login,capturedAt:'2026-12-29T06:00:00+03:00',evidence:'synthetic-inventory.csv',
  entities:{
    'campaign:1':{type:'campaign',id:1,campaignId:1,fields:{negativeKeywords:[],sharedNegativeKeywords:[]}},
    'campaign:2':{type:'campaign',id:2,campaignId:2,fields:{negativeKeywords:[],sharedNegativeKeywords:[]}},
    'group:11':{type:'group',id:11,campaignId:1,fields:{negativeKeywords:[],sharedNegativeKeywords:[],keywordsComplete:true}},
    'group:12':{type:'group',id:12,campaignId:1,fields:{negativeKeywords:[],sharedNegativeKeywords:[],keywordsComplete:true}},
    'group:21':{type:'group',id:21,campaignId:2,fields:{negativeKeywords:[],sharedNegativeKeywords:[],keywordsComplete:true}},
    'keyword:111':{type:'keyword',id:111,campaignId:1,fields:{groupId:11,keyword:'ремонт недорого',state:'ON'}},
    'keyword:112':{type:'keyword',id:112,campaignId:1,groupId:11,fields:{keyword:'заказать ремонт',state:'ON'}},
    'keyword:121':{type:'keyword',id:121,campaignId:1,groupId:12,fields:{keyword:'ремонт недорого',state:'OFF'}},
    'keyword:211':{type:'keyword',id:211,campaignId:2,groupId:21,fields:{keyword:'ремонт недорого',state:'ON'}},
  }});
const request=(candidates,evaluateOn='2027-01-31')=>({accountLogin:login,evaluateOn,candidates});
const campaign=(id,phrase,extra={})=>({id,scope:'campaign',campaignId:1,phrase,...extra});
const group=(id,phrase,groupId=11,extra={})=>({id,scope:'group',campaignId:1,groupId,phrase,...extra});
const row=(report,which)=>report.rows.find(r=>r.rowId===which);

test('protects fractional/positive selected goals, null does not become zero, includes zero clicks and isolates campaign',()=>{
  const result=negativeImpact(dataset(),snapshot(),request([campaign('c','недорого')]));
  const c=result.candidates[0];
  assert.equal(row(c,'r3').status,'protected');
  assert.equal(row(c,'r4').status,'uncertain');
  assert.equal(row(c,'r4').goals['102'],null);
  assert.equal(row(c,'r5').status,'matched');
  assert.equal(row(c,'r5').cost,0);
  assert.equal(row(c,'r6'),undefined);
  assert.equal(c.totals.protected.goals['101'],0.5);
  assert.equal(c.totals.protected.goals['102'],1);
  assert.equal(c.totals.historical.goals['102'],null);
  assert.equal(c.totals.historical.knownSums['goal:102'],1);
  assert.equal(result.actionAllowed,false);
});

test('operator forms are cautious; quote fixes count locally and short alternative compares additional rows',()=>{
  const result=negativeImpact(dataset(),snapshot(),request([campaign('exact','"ремонт недорого"'),campaign('short','недорого',{variantOf:'exact'})]));
  const [quoted,short]=result.candidates;
  assert.equal(row(quoted,'r2'),undefined);
  assert.equal(row(quoted,'r1').status,'uncertain');
  assert.ok(row(quoted,'r1').reasons.includes('operator_semantics_require_ui_check'));
  assert.equal(row(short,'r3').status,'protected');
  assert.equal(result.variants[0].additionalRowIds.includes('r3'),true);
  assert.equal(result.variants[0].additional.protected.rows,1);
  assert.equal(result.variants[0].additional.protected.cost,450);
  assert.equal(row(quoted,'r7').lexical,'partial');
});

test('campaign and group overlap deduplicate historical row cost, not per-candidate total',()=>{
  const result=negativeImpact(dataset(),snapshot(),request([campaign('a','недорого'),group('b','недорого')]));
  assert.equal(result.candidates[0].totals.historical.cost,1100);
  assert.equal(result.candidates[1].totals.historical.cost,1100);
  assert.equal(result.combined.totals.historical.cost,1100);
  assert.equal(result.combined.rows.length,6);
  assert.equal(result.combined.rows.find(r=>r.rowId==='r3').candidateIds.length,2);
  assert.equal(row(result.candidates[1],'r4'),undefined);
});

test('2027 rule changes keyword-only conflict into potential group conflict including autotargeting and preserves other groups',()=>{
  const old=negativeImpact(dataset(),snapshot(),request([campaign('a','недорого')],'2027-01-31')).candidates[0];
  const future=negativeImpact(dataset(),snapshot(),request([campaign('a','недорого')],'2027-02-01')).candidates[0];
  assert.ok(row(old,'r1').reasons.includes('potential_negative_ignored_for_conflicting_keyword'));
  assert.equal(row(old,'r2').status,'matched');
  assert.ok(row(future,'r2').reasons.includes('potential_negative_ignored_for_conflicting_group_including_autotargeting'));
  assert.equal(row(future,'r2').status,'uncertain');
  assert.equal(row(future,'r5').status,'matched'); // inactive keyword in other group is not conflict
  assert.deepEqual(future.conflicts.map(c=>c.keywordId),['111']);
  assert.ok(future.conflicts.every(c=>c.certainty==='lexical_warning_only'));
});

test('partial export or unread negative scope or active keyword inventory prevents matched status',()=>{
  const d=dataset();d.source.complete=false;
  const s=snapshot();delete s.entities['group:12'].fields.sharedNegativeKeywords;
  delete s.entities['group:11'].fields.keywordsComplete;
  const result=negativeImpact(d,s,request([campaign('a','недорого')]));
  const c=result.candidates[0];
  assert.equal(result.status,'incomplete_evidence');
  assert.equal(row(c,'r2').status,'uncertain');
  assert.ok(row(c,'r2').reasons.includes('incomplete_query_export'));
  assert.ok(row(c,'r2').reasons.includes('active_keyword_inventory_unconfirmed'));
  assert.equal(row(c,'r3').status,'protected');
  assert.ok(row(c,'r5').reasons.includes('group_sharedNegativeKeywords_unread'));
});

test('existing negative overlap may not be incremental, no-goal report is not classified zero',()=>{
  const s=snapshot();s.entities['campaign:1'].fields.sharedNegativeKeywords=['недорого'];
  const d=dataset();d.goalIds=[];
  const result=negativeImpact(d,s,request([campaign('a','недорого')]));
  assert.equal(result.status,'incomplete_evidence');
  const r=row(result.candidates[0],'r2');
  assert.equal(r.status,'uncertain');
  assert.ok(r.reasons.includes('possible_existing_negative_overlap_verify_history_and_operators'));
  assert.ok(r.reasons.includes('goal_unknown_not_zero'));
});

test('operator order local approximation and protected actual metric',()=>{
  const d=dataset();d.rows.push({rowId:'reverse',campaignId:1,groupId:12,query:'недорого ремонт',impressions:1,clicks:1,cost:15,goals:{'101':0,'102':0},qualifiedLeads:1});
  const result=negativeImpact(d,snapshot(),request([group('order','[ремонт недорого]',12),group('plain','ремонт недорого',12)]));
  assert.equal(row(result.candidates[0],'reverse'),undefined);
  assert.equal(row(result.candidates[1],'reverse').status,'protected');
  assert.ok(row(result.candidates[1],'reverse').reasons.includes('positive_observed_business_metric'));
});

test('validation rejects mismatched account, duplicate rows, invalid dates, unsupported grain and cross scope variant',()=>{
  const d=dataset();
  assert.throws(()=>negativeImpact(d,{...snapshot(),accountLogin:'other'},request([campaign('a','ремонт')])),/аккаунт/);
  const dup=dataset();dup.rows.push(dup.rows[0]);
  assert.throws(()=>negativeImpact(dup,snapshot(),request([campaign('a','ремонт')])),/rowId/);
  assert.throws(()=>negativeImpact(d,snapshot(),request([campaign('a','ремонт')],'2027-02-31')),/evaluateOn/);
  assert.throws(()=>negativeImpact(d,snapshot(),request([campaign('a','ремонт'),group('b','недорого',11,{variantOf:'a'})])),/scope/);
  const notQuery=dataset();notQuery.source.grain='campaign';
  assert.throws(()=>negativeImpact(notQuery,snapshot(),request([campaign('a','ремонт')])),/query/);
  assert.throws(()=>negativeImpact(d,snapshot(),request([group('a','ремонт',21)])),/другой кампании/);
  assert.throws(()=>negativeImpact(d,snapshot(),{...request([campaign('a','ремонт')]),period:{from:'2026-11-01',to:'2026-11-11'}}),/период/);
});

test('null monetary metric leaves total unknown but known sums inspectable',()=>{
  const d=dataset();d.rows[1].cost=null;
  const result=negativeImpact(d,snapshot(),request([campaign('a','недорого')]));
  assert.equal(result.combined.totals.historical.cost,null);
  assert.equal(result.combined.totals.historical.knownSums.cost,750);
  assert.equal(result.combined.totals.historical.unknownRows.cost,1);
});

test('explicit filtered group scope is not whole campaign and non-search rows stay uncertain',()=>{
  const d=dataset();d.source.scope={campaignIds:['1'],groupIds:['11'],network:'search'};
  d.rows=d.rows.filter(r=>r.groupId===11);
  d.rows[1].network='РСЯ';
  const result=negativeImpact(d,snapshot(),request([campaign('a','недорого'),group('b','недорого')]));
  assert.equal(result.status,'incomplete_evidence');
  assert.ok(row(result.candidates[0],'r2').reasons.includes('export_scope_partial_campaign'));
  assert.ok(row(result.candidates[1],'r2').reasons.includes('non_search_or_unidentified_network'));
  assert.equal(row(result.candidates[1],'r2').status,'uncertain');
});
