// Browser-first audit: consumes a normalized local export, never sends network requests.
const grains = new Set(['campaign', 'group', 'placement', 'query', 'criterion', 'daily']);
const nonempty = x => typeof x === 'string' && x.trim().length > 0;
const id = x => (typeof x === 'string' && /^[1-9]\d*$/.test(x)) || (Number.isSafeInteger(x) && x > 0);
const numeric = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const requireValue = (ok, message) => { if (!ok) throw new TypeError(message); };
const arrayEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
};
const scopeKey = v => {
  if (v === null || v === undefined || v === '' || (typeof v === 'object' && !Object.keys(v).length)) return null;
  return JSON.stringify(canonical(v));
};
export const keyFor = values => JSON.stringify(values.map(v => v == null ? null : String(v)));
export function dateNumber(value) {
  requireValue(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), 'Expected ISO calendar date');
  const t = Date.parse(`${value}T00:00:00Z`);
  requireValue(Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === value, 'Invalid calendar date');
  return t / 86400000;
}
function timestamp(value) {
  requireValue(nonempty(value) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value), 'Timestamp must specify timezone');
  dateNumber(value.slice(0, 10));
  requireValue(Number.isFinite(Date.parse(value)), 'Invalid timestamp');
  return Date.parse(value);
}
function asOfDate(dataset) {
  const formatter = new Intl.DateTimeFormat('en-CA', {timeZone: dataset.timezone, year:'numeric', month:'2-digit', day:'2-digit'});
  const p = Object.fromEntries(formatter.formatToParts(new Date(timestamp(dataset.asOf))).map(({type,value}) => [type,value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function identity(dataset, row) {
  const base = [row.campaignId];
  switch(dataset.source.grain) {
    case 'campaign': return keyFor([...base,row.network]);
    case 'group': return id(row.groupId) ? keyFor([...base,row.groupId,row.network]) : null;
    case 'placement': return nonempty(row.placement) ? keyFor([...base,row.groupId,row.placement,row.network]) : null;
    case 'criterion': return id(row.groupId) && id(row.criterionId) && nonempty(row.criterionType) ? keyFor([...base,row.groupId,row.criterionId,row.criterionType,row.network]) : null;
    case 'query': return id(row.groupId) && id(row.criterionId) && nonempty(row.criterionType) && nonempty(row.query) ? keyFor([...base,row.groupId,row.criterionId,row.criterionType,row.query,row.network]) : null;
    case 'daily': return nonempty(row.date ?? row.day) ? keyFor([...base,row.date ?? row.day,row.network]) : null;
    default: return null;
  }
}
/** Throws on malformed evidence. Missing metrics remain null, not zero. */
export function inspectDataset(dataset) {
  requireValue(dataset && dataset.schemaVersion === 1 && nonempty(dataset.accountLogin), 'Invalid normalized browser dataset');
  const from = dateNumber(dataset.period?.from), to = dateNumber(dataset.period?.to);
  requireValue(from <= to, 'Period start after end');
  requireValue(nonempty(dataset.timezone), 'Missing timezone');
  const observed = dateNumber(asOfDate(dataset));
  requireValue(to <= observed, 'Period extends beyond export asOf');
  requireValue(nonempty(dataset.attribution) && nonempty(dataset.currency) && nonempty(dataset.vat), 'Missing attribution/currency/VAT metadata');
  requireValue(Array.isArray(dataset.goalIds) && dataset.goalIds.every(nonempty) && new Set(dataset.goalIds).size === dataset.goalIds.length, 'Invalid goalIds');
  requireValue(dataset.source?.type === 'browser_export' && nonempty(dataset.source.evidence) && typeof dataset.source.complete === 'boolean' && grains.has(dataset.source.grain), 'Invalid browser export provenance');
  requireValue(Array.isArray(dataset.rows), 'Missing rows');
  const rowIds = new Set(), keys = new Set();
  let missingIdentity = 0;
  for (const row of dataset.rows) {
    requireValue(row && nonempty(row.rowId) && id(row.campaignId), 'Missing row/campaign ID');
    requireValue(!rowIds.has(row.rowId), `Duplicate row ID: ${row.rowId}`);
    rowIds.add(row.rowId);
    for (const f of ['groupId','criterionId']) requireValue(row[f] == null || id(row[f]), `Invalid ${f} for ${row.rowId}`);
    for (const f of ['impressions','clicks','cost','avgImpressionPosition','avgClickPosition','premiumImpressions']) requireValue(row[f] == null || numeric(row[f]), `Invalid ${f} for ${row.rowId}`);
    requireValue(row.premiumImpressions == null || row.impressions == null || row.premiumImpressions <= row.impressions, `Invalid premium impressions for ${row.rowId}`);
    requireValue(row.goals && typeof row.goals === 'object' && !Array.isArray(row.goals), `Missing goals mapping for ${row.rowId}`);
    for (const [g,v] of Object.entries(row.goals)) requireValue(dataset.goalIds.includes(g) && (v == null || numeric(v)), `Invalid goal ${g} for ${row.rowId}`);
    if (dataset.source.grain === 'daily' && (row.date != null || row.day != null)) {
      const d = dateNumber(row.date ?? row.day);
      requireValue(from <= d && d <= to, `Row date out of period for ${row.rowId}`);
    }
    const k = identity(dataset,row);
    if (k === null) missingIdentity++;
    else { requireValue(!keys.has(k), `Duplicate grain key: ${k}`); keys.add(k); }
  }
  return {from,to,observed,days:to-from+1,missingIdentity,complete: dataset.source.complete && missingIdentity === 0,scope:scopeKey(dataset.source.scope)};
}
export function compareMetadata(a,b,{allowDifferentGrain=false, samePeriod=false, equalLength=false}={}) {
  const ai = inspectDataset(a), bi = inspectDataset(b);
  const reasons = [];
  for (const f of ['accountLogin','timezone','attribution','currency','vat']) if (a[f] !== b[f]) reasons.push(`different_${f}`);
  if (!arrayEqual([...a.goalIds].sort(), [...b.goalIds].sort())) reasons.push('different_goalIds');
  if (!allowDifferentGrain && a.source.grain !== b.source.grain) reasons.push('different_grain');
  if (ai.scope === null || bi.scope === null) reasons.push('missing_scope');
  else if (ai.scope !== bi.scope) reasons.push('different_scope');
  if (!ai.complete || !bi.complete) reasons.push('incomplete_export_or_identity');
  if (samePeriod ? ai.from !== bi.from || ai.to !== bi.to : ai.to >= bi.from) reasons.push(samePeriod?'different_period':'period_overlap_or_order');
  if (equalLength && ai.days !== bi.days) reasons.push('different_period_length');
  if (ai.to >= ai.observed || bi.to >= bi.observed) reasons.push('open_period');
  return {compatible:reasons.length===0,reasons, first:ai, second:bi};
}
export function validatePolicy(dataset, policy) {
  requireValue(policy && nonempty(policy.goalId) && dataset.goalIds.includes(policy.goalId), 'Policy goalId must be selected in export');
  requireValue(numeric(policy.targetCpa) && policy.targetCpa > 0, 'Policy targetCpa must be positive');
  for(const f of ['minClicks','minImpressions','conversionLagDays']) requireValue(Number.isSafeInteger(policy[f]) && policy[f]>=0, `Policy ${f} must be a nonnegative integer`);
  if(policy.maxCpaRatio!==undefined) requireValue(numeric(policy.maxCpaRatio)&&policy.maxCpaRatio>=1,'maxCpaRatio must be >= 1');
  if(policy.cpaIncreaseRatio!==undefined) requireValue(numeric(policy.cpaIncreaseRatio)&&policy.cpaIncreaseRatio>=1,'cpaIncreaseRatio must be >= 1');
  if(policy.trafficDropRatio!==undefined) requireValue(numeric(policy.trafficDropRatio)&&policy.trafficDropRatio>0&&policy.trafficDropRatio<=1,'trafficDropRatio must be between 0 and 1');
  if(policy.maxSnapshotAgeHours!==undefined) requireValue(numeric(policy.maxSnapshotAgeHours)&&policy.maxSnapshotAgeHours>0,'maxSnapshotAgeHours must be positive');
  return policy;
}
export function isMature(info,policy) {return info.to<info.observed && info.observed-info.to>policy.conversionLagDays;}
export function metrics(rows,goalId) {
  const total = field => rows.length && rows.every(r=>numeric(r[field])) ? rows.reduce((acc,r)=>acc+r[field],0) : null;
  const impressions = total('impressions'), clicks=total('clicks'), cost=total('cost');
  const goalResults = rows.length && rows.every(r=>numeric(r.goals[goalId])) ? rows.reduce((a,r)=>a+r.goals[goalId],0) : null;
  return {rows:rows.length,impressions,clicks,cost,goalResults,cpa:cost!==null&&goalResults>0?cost/goalResults:null,
    ctr:clicks!==null&&impressions>0?clicks/impressions:null, cpc:cost!==null&&clicks>0?cost/clicks:null};
}
function groupRows(dataset) {
  const map=new Map();
  const put=(scope,row)=>{
    const key=keyFor([scope.kind,scope.campaignId,scope.groupId,scope.placement,scope.network]);
    if(!map.has(key)) map.set(key,{scope,rows:[]});
    map.get(key).rows.push(row);
  };
  for(const row of dataset.rows) {
    put({kind:'campaign',campaignId:String(row.campaignId)},row);
    // Never invent an unavailable slice or mix different grain exports.
    if(['group','placement','query','criterion'].includes(dataset.source.grain)&&id(row.groupId)) put({kind:'group',campaignId:String(row.campaignId),groupId:String(row.groupId)},row);
    if(dataset.source.grain==='placement'&&nonempty(row.placement)) put({kind:'placement',campaignId:String(row.campaignId),...(id(row.groupId)?{groupId:String(row.groupId)}:{}),placement:row.placement,network:row.network??null},row);
  }
  return map;
}
const activeWords = new Set(['active','on','running','enabled','активна','идут показы','идёт показ','показы идут']);
const inactiveWords = new Set(['paused','suspended','off','stopped','archived','archive','ended','finished','deleted','остановлена','в архиве','архивная','приостановлена','завершена']);
const lower=x=>typeof x==='string'?x.trim().toLowerCase():'';
function state(entity) {
  const status=lower(entity?.fields?.state??entity?.fields?.status);
  return activeWords.has(status)?'active':inactiveWords.has(status)?'inactive':'unknown';
}
function entityOf(snapshot,type,value) {return snapshot?.entities?.[`${type}:${value}`]??null;}
function goalState(campaign,snapshot,goalId) {
  const g=campaign?.fields?.goals, ctr=campaign?.fields?.counterIds;
  if(Array.isArray(ctr)&&ctr.length===0) return 'counter_absent';
  if(Array.isArray(g)&&g.length===0) return 'goals_absent';
  if(!Array.isArray(ctr)||!ctr.length||!Array.isArray(g)) return 'unknown';
  const found=g.some(v=>String(typeof v==='object'&&v!==null?v.id??v.goalId??v.GoalId:v)===goalId);
  return found?'configured_not_delivery_verified':'selected_goal_not_configured';
}
function snapshotFlags(snapshot, reportInfo, dataset,policy) {
  requireValue(snapshot && snapshot.accountLogin===dataset.accountLogin && nonempty(snapshot.evidence) && snapshot.entities && typeof snapshot.entities==='object' && !Array.isArray(snapshot.entities), 'Snapshot account/provenance mismatch');
  const when=timestamp(snapshot.capturedAt);
  const ageHours=Math.abs(timestamp(dataset.asOf)-when)/3600000;
  const fresh=policy.maxSnapshotAgeHours===undefined?dateNumber(asOfDate({...dataset,asOf:snapshot.capturedAt}))===reportInfo.observed:ageHours<=policy.maxSnapshotAgeHours;
  for(const [key,e] of Object.entries(snapshot.entities)) requireValue(e&&id(e.id)&&id(e.campaignId)&&key===`${e.type}:${e.id}`&&e.fields&&typeof e.fields==='object'&&!Array.isArray(e.fields),'Invalid snapshot entity');
  return {fresh,ageHours,capturedAt:snapshot.capturedAt,evidence:snapshot.evidence};
}
/** Produces findings only; does not execute or suggest automatic budget writes. */
export function healthAudit(dataset,snapshot,policy,previousDataset) {
  const info=inspectDataset(dataset);
  validatePolicy(dataset,policy);
  const snap=snapshotFlags(snapshot,info,dataset,policy);
  const closed=info.to<info.observed, mature=isMature(info,policy);
  const comparable=previousDataset?compareMetadata(previousDataset,dataset,{equalLength:true}):null;
  const previousMature=comparable?.compatible===true&&isMature(comparable.first,policy);
  const previous=comparable?.compatible?groupRows(previousDataset):new Map();
  const current=groupRows(dataset);
  // Only surface absent rows for explicitly scoped IDs; filtered exports may omit others.
  const scopeFilter=dataset.source.scope;
  const explicitIds=(key,single)=>{const a=scopeFilter?.[key], b=scopeFilter?.[single];return new Set((Array.isArray(a)?a:b!=null?[b]:[]).filter(id).map(String));};
  const explicitCampaigns=explicitIds('campaignIds','campaignId'), explicitGroups=explicitIds('groupIds','groupId');
  for(const e of Object.values(snapshot.entities)) {
    if(e.type!=='campaign'&&e.type!=='group') continue;
    if(e.type==='campaign'&&!explicitCampaigns.has(String(e.id))) continue;
    if(e.type==='group'&&(!explicitGroups.has(String(e.id))||!['group','query','criterion','placement'].includes(dataset.source.grain))) continue;
    const scope={kind:e.type,campaignId:String(e.campaignId),...(e.type==='group'?{groupId:String(e.id)}:{})};
    const key=keyFor([scope.kind,scope.campaignId,scope.groupId,scope.placement,scope.network]);
    if(!current.has(key)) current.set(key,{scope,rows:[]});
  }
  const findings=[],slices=[];
  const record=(scope,code,why,action,evidence,severity='review')=>findings.push({scope,code,why,action,evidence,severity});
  for(const [key,{scope,rows}] of current) {
    const campaign=entityOf(snapshot,'campaign',scope.campaignId), group=scope.groupId?entityOf(snapshot,'group',scope.groupId):null;
    const live=state(campaign)==='inactive'||state(group)==='inactive'?'inactive':state(campaign)==='active'&&(scope.groupId?state(group)==='active':true)?'active':'unknown';
    const stat=snap.fresh?live:'unknown';
    const m=metrics(rows,policy.goalId), previousRows=previous.get(key)?.rows;
    const before=previousRows?.length?metrics(previousRows,policy.goalId):null;
    const convState=m.goalResults===null?'unknown':m.goalResults===0?'recorded_zero':'recorded_positive';
    const delta=before?Object.fromEntries(['impressions','clicks','cost','ctr','cpc','goalResults','cpa'].map(field=>[field,(field==='goalResults'||field==='cpa')&&!(mature&&previousMature)||m[field]===null||before[field]===null?null:{absolute:m[field]-before[field],relative:before[field]===0?null:(m[field]-before[field])/before[field]}])):null;
    slices.push({scope,state:stat,stateAsOf:snapshot.capturedAt,metrics:m,goalState:convState,previous:before,delta});
    const evidence={report:dataset.source.evidence,rowIds:rows.map(r=>r.rowId),snapshot:snapshot.evidence,capturedAt:snapshot.capturedAt};
    if(!snap.fresh){record(scope,'snapshot_stale','Snapshot and export freshness are not aligned','Refresh current status in UI before any decision',evidence);continue;}
    if(stat==='inactive') {if(m.cost>0)record(scope,'historical_inactive_spend','Historical spend on currently inactive object; not an active leak','Keep historical context; do not activate or change',evidence,'info');continue;}
    if(!rows.length) record(scope,'no_export_row','No row present; this is not zero impressions or conversions','Verify date, inclusion/filter and status',evidence);
    if(scope.kind==='campaign'&&stat==='active') {
      const gs=goalState(campaign,snapshot,policy.goalId);
      if(gs!=='configured_not_delivery_verified')record(scope,gs==='unknown'?'tracking_unknown':'tracking_configuration_review',`Tracking evidence: ${gs}; configured goal does not prove delivery`,'Verify counters, goal IDs and CRM delivery before interpreting CPA',evidence,gs==='unknown'?'review':'attention');
    }
    if(scope.kind==='group') {
      const serving=lower(group?.fields?.servingStatus??group?.fields?.ServingStatus);
      if(serving==='rarely_served'||serving==='мало показов')record(scope,'rarely_served','Reported RARELY_SERVED status, not proof of insufficient bids','Inspect demand, eligibility, constraints and learning separately',evidence);
      const moderation=lower(group?.fields?.moderationStatus??group?.fields?.moderation??group?.fields?.ModerationStatus);
      if(['rejected','disapproved','отклонена','отклонено'].includes(moderation))record(scope,'moderation_rejection','Explicit moderation rejection','Read moderation reason in UI; no blind resend',evidence,'attention');
      else if(['pending','draft','moderation','на модерации'].includes(moderation))record(scope,'moderation_pending','Moderation pending/draft','Wait for or verify status; not a demand diagnosis',evidence);
      const ads=Object.values(snapshot.entities).filter(a=>a.type==='ad'&&String(a.groupId??a.fields?.groupId)===scope.groupId);
      const rejected=ads.filter(a=>['rejected','disapproved','отклонено','отклонена'].includes(lower(a.fields?.moderationStatus??a.fields?.moderation??a.fields?.status))&&state(a)!=='inactive');
      if(rejected.length)record(scope,'ads_rejected','At least one ad explicitly rejected; active group may still contain eligible ads','Read exact ad reasons and other eligible ads',{...evidence,adIds:rejected.map(a=>String(a.id))},'attention');
    }
    if(stat==='unknown') {record(scope,'state_unknown','Current active status not established','Re-read the campaign/group status in UI',evidence);continue;}
    if(m.cost>0&&m.goalResults===null)record(scope,'spend_conversion_unknown','Spend present but selected goal count is unknown, not zero','Verify goal and full report; do not blacklist',evidence,'attention');
    if(!info.complete||!closed||!rows.length)continue;
    const volume=m.clicks!==null&&m.impressions!==null&&m.clicks>=policy.minClicks&&m.impressions>=policy.minImpressions;
    if(mature&&volume) {
      if(m.goalResults===0&&m.cost!==null&&m.cost>=policy.targetCpa)record(scope,'zero_recorded_goal_after_spend','Mature selected-goal count is zero after agreed CPA-sized spend; no causal proof','Check offer, tracking, CRM and sample; propose a bounded change only after review',evidence,'attention');
      if(m.cpa!==null&&policy.maxCpaRatio!==undefined&&m.cpa>policy.targetCpa*policy.maxCpaRatio)record(scope,'cpa_above_agreed_limit','Selected-goal CPA exceeds agreed threshold; goal events are not paid patients or verified leads','Review attribution, quality and economic constraints before proposing changes',evidence,'attention');
    } else if(!mature&&m.cost>0) record(scope,'conversion_lag','Conversion window not mature','Repeat after agreed lag; do not interpret zero as failure',evidence);
    if(before&&mature&&previousMature&&volume&&before.clicks!==null&&before.clicks>=policy.minClicks&&before.impressions!==null&&before.impressions>=policy.minImpressions&&before.cpa>0&&m.cpa!==null&&policy.cpaIncreaseRatio!==undefined&&m.cpa>before.cpa*policy.cpaIncreaseRatio)record(scope,'observed_cpa_increase','Selected-goal CPA increased between comparable mature periods; attribution is not causation','Check tracking, CRM and trend before proposing action',{...evidence,previousReport:previousDataset.source.evidence,previousRowIds:previousRows.map(r=>r.rowId)});
    if(before&&policy.trafficDropRatio!==undefined&&before.impressions!==null&&before.impressions>=policy.minImpressions&&before.impressions>0&&m.impressions!==null&&m.impressions<=before.impressions*(1-policy.trafficDropRatio))record(scope,'observed_impression_drop','Impressions decreased across comparable closed periods, not causally attributed','Check coverage, budget, seasonality and serving status',{...evidence,previousReport:previousDataset.source.evidence,previousRowIds:previousRows.map(r=>r.rowId)});
  }
  const limitations=[];
  if(!dataset.source.complete)limitations.push('Browser export declared incomplete; optimization metrics are not actionable.');
  if(info.missingIdentity)limitations.push('Some grain keys are incomplete; aggregate completeness cannot be trusted.');
  if(!closed)limitations.push('Open period: no optimization flags from period ratios.');
  if(!mature)limitations.push('Agreed conversion lag has not elapsed.');
  if(!snap.fresh)limitations.push('Snapshot current-state evidence is stale relative to export; refresh.');
  if(previousDataset&&!comparable.compatible)limitations.push('Comparison blocked: '+comparable.reasons.join(', '));
  if(previousDataset&&comparable.compatible&&!previousMature)limitations.push('Previous period not conversion-mature; no causal CPA comparison.');
  if(!dataset.rows.length)limitations.push('No rows returned; not evidence of zero spend.');
  if(policy.maxCpaRatio===undefined)limitations.push('CPA threshold not specified; CPA alert disabled.');
  if(policy.trafficDropRatio===undefined)limitations.push('Traffic-change threshold not specified; traffic comparison alert disabled.');
  return {status:!info.complete||!closed||!snap.fresh||!dataset.rows.length?'partial':'ok',accountLogin:dataset.accountLogin,goalId:policy.goalId,sourceEvidence:dataset.source.evidence,grain:dataset.source.grain,period:dataset.period,snapshot:snap,closed,mature,comparison:comparable?{status:comparable.compatible?'comparable':'blocked',reasons:comparable.reasons,previousPeriod:previousDataset.period,previousMature}:null,totals:metrics(dataset.rows,policy.goalId),slices,findings,limitations,automaticChanges:false};
}
