import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChangePlan } from '../scripts/lib/operations.mjs';
import { createChangeJournal,appendChange,followupDue,evaluateChange,recordChangeReview } from '../scripts/lib/browser-journal.mjs';

const scope={ campaigns:['456'],networks:['search'],statuses:'all' };
const metadata={ timezone:'Europe/Moscow',goalId:'789',attribution:'AUTO',currency:'RUB',vat:'included',grain:'campaign',filters:scope,lagDays:3,simultaneousChanges:[] };
function makeInput(changeAt='2026-10-13T10:05:00+03:00',reason='synthetic correction'){
  const t=new Date(changeAt).getTime(); const time=offset=>new Date(t+offset*60000).toISOString();
  const before={ accountLogin:'synthetic-account',counterIds:[123],capturedAt:time(-4),evidence:'fixture:before',entities:{
    'campaign:456':{type:'campaign',id:456,campaignId:456,fields:{budget:5000,strategy:'maximum_clicks',goals:[789],schedule:'24/7',status:'paused',regions:[39],placements:['search'],autoRecommendations:false}},
    'ad:555':{type:'ad',id:555,campaignId:456,fields:{href:'https://example.invalid/old',titles:['Synthetic title']}}
  }};
  const plan=buildChangePlan(before,{accountLogin:before.accountLogin,owner:'synthetic-owner',reason,changes:[{entityKey:'ad:555',field:'href',value:'https://example.invalid/new'}]},{now:time(-3)});
  const after=structuredClone(before); after.capturedAt=time(1); after.evidence='fixture:after'; after.entities['ad:555'].fields.href='https://example.invalid/new';
  return {...metadata,before,plan,after,authorization:{planHash:plan.planHash,approvedAt:time(-2),evidence:'fixture:approved-exact-plan'},appliedAt:changeAt};
}
const now='2026-11-02T10:00:00+03:00';
const newJournal=(input=makeInput())=>appendChange(createChangeJournal(),input,{now});
function data(window,variant='before'){
  return {schemaVersion:1,accountLogin:'synthetic-account',period:{...window},asOf:now,timezone:'Europe/Moscow',attribution:'AUTO',goalIds:['789','790'],currency:'RUB',vat:'included',
    source:{type:'browser_export',evidence:'fixture:'+variant,complete:true,grain:'campaign',scope},
    rows:[{rowId:'r1',campaignId:'456',impressions:1000,clicks:100,cost:3000,goals:{'789':3,'790':30}},
      {rowId:'unrelated',campaignId:'777',impressions:99999,clicks:1000,cost:9999,goals:{'789':100,'790':0}}]};
}
function comparison(days=7,input=makeInput()){
  const journal=newJournal(input),entry=journal.entries[0], window=entry.windows.find(w=>w.days===days);
  const b=data(window.before),a=data(window.after,'after'); a.rows[0]={rowId:'r2',campaignId:456,impressions:1200,clicks:120,cost:2400,goals:{'789':4,'790':150}};
  return {journal,id:entry.id,b,a,options:{days,now}};
}
const evaluate=c=>evaluateChange(c.journal,c.id,c.b,c.a,c.options);

test('append verifies exact plan, readback and authorization, preserves hashes/immutable original',()=>{
  const initial=createChangeJournal(),input=makeInput(); const journal=appendChange(initial,input,{now});
  assert.equal(initial.entries.length,0); assert.equal(journal.entries.length,1);
  const e=journal.entries[0]; assert.equal(e.planHash,input.plan.planHash); assert.equal(e.approvedAt,input.authorization.approvedAt);
  assert.deepEqual(e.campaignIds,['456']);assert.deepEqual(e.changedFields,[{entityKey:'ad:555',field:'href'}]);
  assert.ok(e.beforeHash && e.afterHash && e.entryHash && journal.journalHash); assert.ok(!JSON.stringify(journal).includes('example.invalid'));
  input.filters={bad:1}; assert.deepEqual(e.filters,scope);
  const copy=newJournal();assert.equal(copy.entries[0].id,e.id);
  assert.throws(()=>appendChange(journal,makeInput(),{now}),/Повторный план/);
});
test('reject missing authorization wrong hash, pre-plan or after-change approval, false readback and future snapshots',()=>{
  for(const mutate of [i=>delete i.authorization, i=>i.authorization.planHash='another',i=>i.authorization.evidence='',i=>i.authorization.approvedAt='2026-10-13T10:06:00+03:00',i=>i.authorization.approvedAt='2026-10-12T10:00:00+03:00',i=>i.after.entities['campaign:456'].fields.budget=9999,i=>i.after.capturedAt='2026-11-03T10:00:00+03:00']){
    const i=makeInput();mutate(i);assert.throws(()=>appendChange(createChangeJournal(),i,{now}));
  }
});
test('tampered entries and journal are refused',()=>{
  const c=comparison(); c.journal.entries[0].campaignIds.push('9'); assert.throws(()=>evaluate(c),/hash журнала/);
  const j=newJournal(); j.entries=[]; assert.throws(()=>followupDue(j,{now}),/hash журнала/);
});
test('window dates, timezone, lag and overdue followups are explicit',()=>{
  const j=newJournal();const entry=j.entries[0];
  assert.deepEqual(entry.windows,[{days:7,before:{from:'2026-10-06',to:'2026-10-12'},after:{from:'2026-10-14',to:'2026-10-20'},dueDate:'2026-10-24'},
    {days:14,before:{from:'2026-09-29',to:'2026-10-12'},after:{from:'2026-10-14',to:'2026-10-27'},dueDate:'2026-10-31'}]);
  assert.deepEqual(followupDue(j,{now:'2026-10-23T23:59:59+03:00'}).map(x=>x.status),['waiting','waiting']);
  assert.deepEqual(followupDue(j,{now:'2026-10-23T21:00:00Z'}).map(x=>x.status),['due','waiting']);
  assert.deepEqual(followupDue(j,{now}).map(x=>[x.status,x.overdueDays]),[['overdue',9],['overdue',2]]);
  assert.throws(()=>followupDue(j,{}),/now/);
});
test('not-due review does not compare on premature data; immature export after due remains insufficient',()=>{
  const c=comparison();c.options.now='2026-10-23T12:00:00+03:00';assert.equal(evaluate(c).status,'not_due');
  c.options.now=now;c.a.asOf='2026-10-23T23:59:00+03:00'; const r=evaluate(c);assert.equal(r.status,'insufficient_data');assert.match(r.reasons.join(' '),/незрелые/);assert.equal(r.delta,null);
});
test('7- and 14-day comparisons sum only affected scope and selected goal with ratios',()=>{
  for(const days of [7,14]){const c=comparison(days);const r=evaluate(c);assert.equal(r.status,'compared');
    assert.equal(r.before.goalActions,3); assert.equal(r.after.goalActions,4); assert.equal(r.before.cost,3000);assert.equal(r.after.cost,2400);
    assert.equal(r.before.costPerGoal,1000);assert.equal(r.after.costPerGoal,600);assert.equal(r.delta.costPerGoal.percent,-40);
    assert.match(r.outcomeLabel,/не подтверждённые заявки/);assert.match(r.interpretation,/причинный эффект не установлен/i);
  }
});
test('account, attribution, VAT, currency, scope, grain and chosen goals must match',()=>{
  for(const mutate of [c=>c.a.accountLogin='other',c=>c.a.attribution='other',c=>c.a.vat='excluded',c=>c.a.currency='EUR',c=>c.a.source.scope='all',c=>delete c.a.source.scope,c=>c.a.source.grain='query',c=>c.a.goalIds=['790'],c=>c.a.goalIds=['789'],c=>c.a.timezone='UTC']){
    const c=comparison(); mutate(c); assert.throws(()=>evaluate(c));
  }
});
test('period overlap, partial calendar, future timestamp and duplicate rows rejected',()=>{
  for(const mutate of [c=>c.a.period.from='2026-10-13',c=>c.a.period.to='2026-10-19',c=>c.a.period.from='2026-10-05',c=>c.a.asOf='2026-11-03T10:00:00+03:00',c=>c.a.rows.push({...c.a.rows[0]}),c=>c.a.rows.push({...c.a.rows[0],rowId:'different-id'})]){
    const c=comparison();mutate(c);assert.throws(()=>evaluate(c));
  }
});
test('incomplete export, absent rows and null goals remain unknown rather than zero',()=>{
  for(const mutate of [c=>c.a.source.complete=false,c=>c.a.rows.shift(),c=>c.b.rows[0].goals['789']=null,c=>delete c.b.rows[0].goals['789'],c=>c.a.rows[0].cost=null]){
    const c=comparison();mutate(c);const r=evaluate(c);assert.equal(r.status,'insufficient_data');assert.equal(r.delta,null);assert.ok(r.reasons.length);
  }
  const c=comparison();c.a.rows[0].goals['789']=0;const r=evaluate(c);assert.equal(r.status,'compared');assert.equal(r.after.goalActions,0);assert.equal(r.after.costPerGoal,null);assert.equal(r.delta.costPerGoal.percent,null);
});
test('simultaneous changes and other overlapping recorded campaigns are reported as confounders',()=>{
  const input=makeInput();input.simultaneousChanges=['Праздничная неделя'];const c=comparison(7,input);
  c.journal=appendChange(c.journal,makeInput('2026-10-17T10:05:00+03:00','another intervention'),{now});
  const r=evaluate(c);assert.equal(r.status,'compared_with_confounders');assert.equal(r.confounders.length,2);assert.match(r.confounders.join(' '),/another intervention/);
});
test('record successful review once; incomplete review stays due and immutable review is verified',()=>{
  const c=comparison();const pending=structuredClone(c.a);pending.source.complete=false;
  assert.throws(()=>recordChangeReview(c.journal,c.id,c.b,pending,c.options),/закрыть проверку/);
  const r=recordChangeReview(c.journal,c.id,c.b,c.a,c.options);
  assert.equal(c.journal.reviews.length,0);assert.equal(r.reviews.length,1);assert.equal(followupDue(r,{now})[0].status,'reviewed');
  assert.throws(()=>recordChangeReview(r,c.id,c.b,c.a,c.options),/уже записана/);
  r.reviews[0].evaluation.before.cost=0;assert.throws(()=>followupDue(r,{now}),/hash журнала/);
});
