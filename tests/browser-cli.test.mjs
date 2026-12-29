import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import writeXlsxFile from 'write-excel-file/node';
const cli=fileURLToPath(new URL('../scripts/yd.mjs',import.meta.url));
const scope={campaignIds:['101'],network:'search'};
const now='2026-12-29T10:00:00+03:00';
const passport=(period,format,grain,columns,expectedTotals)=>({schemaVersion:1,accountLogin:'demo',period,asOf:now,timezone:'Europe/Moscow',attribution:'AUTO',goalIds:['11'],currency:'RUB',vat:'included',source:{type:'browser_export',evidence:'fixture:browser-control',complete:true,grain,scope,expectedRows:1,expectedTotals},format,delimiter:';',sheet:'Report',decimalSeparator:'.',moneyScale:1,headerRow:1,dataEndRow:2,columns});
const col={campaignId:'CID',groupId:'GID',criterionId:'KID',criterionType:'TYPE',query:'Query',impressions:'I',clicks:'C',cost:'Cost',avgImpressionPosition:'Pos',goals:{'11':'Goal'}};
const ccol={campaignId:'CID',impressions:'I',clicks:'C',cost:'Cost',goals:{'11':'Goal'}};
const dates=(from,to)=>({from,to});
const tot=(impressions,clicks,cost,goal)=>({impressions,clicks,cost,goals:{'11':goal}});
const snapshot=(capturedAt=now)=>({accountLogin:'demo',counterIds:[123],capturedAt,evidence:'fixture:browser-snapshot',entities:{'campaign:101':{type:'campaign',id:101,campaignId:101,fields:{budget:5000,strategy:'maximum_clicks',goals:[11],schedule:'24/7',status:'ON',regions:[213],placements:['search'],autoRecommendations:false,negativeKeywords:[],sharedNegativeKeywords:[]}},'group:201':{type:'group',id:201,campaignId:101,fields:{status:'ON',negativeKeywords:[],sharedNegativeKeywords:[],keywordsComplete:true,servingStatus:'ELIGIBLE'}},'keyword:301':{type:'keyword',id:301,campaignId:101,fields:{groupId:201,keyword:'ремонт',state:'ON'}}}});
function setup(){const d=mkdtempSync(join(tmpdir(),'yd browser #%-'));const path=n=>join(d,n);const save=(n,v)=>{writeFileSync(path(n),JSON.stringify(v));return path(n);};const load=n=>JSON.parse(readFileSync(path(n),'utf8'));const run=(...args)=>execFileSync(process.execPath,[cli,...args],{cwd:d,stdio:['ignore','pipe','pipe']});return{d,path,save,load,run,close:()=>rmSync(d,{recursive:true,force:true})};}
test('end-to-end XLSX/CSV browser export → report → negative + health + growth, no Direct credentials/API',async()=>{const t=setup();try{
  const h=passport(dates('2026-10-01','2026-10-14'),'xlsx','query',col,tot(500,80,400,4));
  const r=passport(dates('2026-12-01','2026-12-14'),'csv','query',col,tot(500,80,500,0));
  await writeXlsxFile([{sheet:'Report',data:[['CID','GID','KID','TYPE','Query','I','C','Cost','Pos','Goal'],[101,201,301,'keyword','ремонт бесплатно',500,80,400,1,4]]}]).toFile(t.path('historical.xlsx'));
  writeFileSync(t.path('recent.csv'),'CID;GID;KID;TYPE;Query;I;C;Cost;Pos;Goal\n101;201;301;keyword;ремонт бесплатно;500;80;500;3;0\n');
  t.run('browser-import','historical.xlsx','--manifest',t.save('h-meta.json',h),'--out','h.json');t.run('browser-import','recent.csv','--manifest',t.save('r-meta.json',r),'--out','r.json');
  assert.equal(t.load('h.json').source.complete,true);assert.equal(t.load('r.json').source.complete,true);
  t.save('snapshot.json',snapshot());t.save('policy.json',{goalId:'11',targetCpa:200,minClicks:20,minImpressions:100,conversionLagDays:2,maxCpaRatio:1.5,minHistoricalConversions:2,positionDrop:0.5});
  t.run('browser-negative','h.json','--snapshot','snapshot.json','--candidates',t.save('candidate.json',{accountLogin:'demo',evaluateOn:'2026-12-29',candidates:[{id:'one',scope:'group',campaignId:'101',groupId:'201',phrase:'бесплатно'}]}),'--out','negative.json');assert.equal(t.load('negative.json').combined.totals.protected.goals['11'],4);assert.equal(t.load('negative.json').actionAllowed,false);
  t.run('browser-health','r.json','--snapshot','snapshot.json','--policy','policy.json','--previous','h.json','--out','health.json');const health=t.load('health.json');assert.ok(health.findings.some(f=>f.code==='zero_recorded_goal_after_spend'));assert.equal(health.automaticChanges,false);
  t.run('browser-growth','h.json','--recent','r.json','--policy','policy.json','--out','growth.json');assert.equal(t.load('growth.json').candidates.length,1);assert.equal(t.load('growth.json').automaticChanges,false);
  const tampered=t.load('r.json');tampered.rows[0].cost=0;t.save('tampered.json',tampered);assert.throws(()=>t.run('browser-health','tampered.json','--snapshot','snapshot.json','--policy','policy.json','--out','bad.json'),/datasetHash/);
}finally{t.close();}});
test('end-to-end verified browser change → immutable journal → explicit due windows → measured review',()=>{const t=setup();try{
  const prior=snapshot('2026-12-09T10:00:00+03:00');t.save('before.json',prior);const req={accountLogin:'demo',owner:'fixture-owner',reason:'fixture edit',changes:[{entityKey:'campaign:101',field:'negativeKeywords',value:['нецелевой']}]};
  // Existing plan command uses real now. Build a deterministic historical plan through existing library in fixture; CLI journal verifies it.
  const plan=buildHistorical(prior,req);const after=structuredClone(prior);after.capturedAt='2026-12-09T10:05:00+03:00';after.evidence='fixture:after';after.entities['campaign:101'].fields.negativeKeywords=['нецелевой'];
  t.run('browser-journal-init','--out','journal-1.json');const input={before:prior,plan,after,authorization:{planHash:plan.planHash,approvedAt:'2026-12-09T10:02:00+03:00',evidence:'fixture:approved'},appliedAt:'2026-12-09T10:03:00+03:00',timezone:'Europe/Moscow',goalId:'11',attribution:'AUTO',currency:'RUB',vat:'included',grain:'campaign',filters:scope,lagDays:2,simultaneousChanges:[]};
  t.run('browser-journal-append','journal-1.json','--input',t.save('input.json',input),'--now',now,'--out','journal-2.json');const j=t.load('journal-2.json');const id=j.entries[0].id;assert.equal(t.load('journal-1.json').entries.length,0);assert.throws(()=>t.run('browser-journal-init','--out','journal-1.json'),/существует/);
  t.run('browser-journal-due','journal-2.json','--now',now,'--out','due.json');assert.ok(t.load('due.json').some(r=>r.status==='overdue'||r.status==='due'));
  const win=j.entries[0].windows.find(w=>w.days===7);
  for(const [name,period,cost,goal] of [['old',win.before,500,2],['new',win.after,400,4]]){
    const m=passport(period,'tsv','campaign',ccol,tot(500,40,cost,goal));writeFileSync(t.path(name+'.tsv'),`CID\tI\tC\tCost\tGoal\n101\t500\t40\t${cost}\t${goal}\n`);t.run('browser-import',name+'.tsv','--manifest',t.save(name+'-meta.json',m),'--out',name+'.json');
  }
  t.run('browser-journal-review','journal-2.json','--id',id,'--before','old.json','--after','new.json','--days','7','--now',now,'--out','result.json');const result=t.load('result.json');assert.equal(result.status,'compared');assert.equal(result.before.costPerGoal,250);assert.equal(result.after.costPerGoal,100);
  t.run('browser-journal-review','journal-2.json','--id',id,'--before','old.json','--after','new.json','--days','7','--now',now,'--record','--out','journal-3.json');assert.equal(t.load('journal-3.json').reviews.length,1);
}finally{t.close();}});
import {buildChangePlan} from '../scripts/lib/operations.mjs';
function buildHistorical(before,req){return buildChangePlan(before,req,{now:'2026-12-09T10:01:00+03:00'});}
