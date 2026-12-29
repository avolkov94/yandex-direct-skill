// Search opportunities from browser exports. Observed differences do not establish cause.
import {inspectDataset,compareMetadata,validatePolicy,isMature,metrics,keyFor} from './browser-health.mjs';
const nonempty=x=>typeof x==='string'&&x.trim().length>0;
const id=x=>(typeof x==='string'&&/^[1-9]\d*$/.test(x))||(Number.isSafeInteger(x)&&x>0);
const numeric=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0;
const position=x=>numeric(x)&&x>0?x:null;
const requireValue=(ok,message)=>{if(!ok)throw new TypeError(message);};
const searchNetwork=x=>['search','поиск','поисковая выдача','search_only','search results','search_results'].includes(typeof x==='string'?x.trim().toLowerCase():'');
function isSearchScope(scope) {
  if(typeof scope==='string')return searchNetwork(scope);
  if(!scope||typeof scope!=='object')return false;
  return searchNetwork(scope.network)||searchNetwork(scope.placement)||searchNetwork(scope.adNetworkType)||scope.searchOnly===true||
    (Array.isArray(scope.networks)&&scope.networks.length>0&&scope.networks.every(searchNetwork));
}
function proofOfSearch(dataset,policy) {
  if(dataset.rows.some(r=>r.network!=null&&!searchNetwork(r.network)))return 'non_search_rows';
  if(dataset.rows.every(r=>searchNetwork(r.network))&&dataset.rows.length)return null;
  return isSearchScope(dataset.source.scope)||nonempty(policy.searchScopeEvidence)?null:'search_scope_unverified';
}
function conditionKey(row){return id(row.groupId)&&id(row.criterionId)&&nonempty(row.criterionType)?keyFor([row.campaignId,row.groupId,row.criterionId,row.criterionType]):null;}
function rowKey(row,grain){const ck=conditionKey(row);return ck!==null&& (grain!=='query'||nonempty(row.query))?keyFor([ck,grain==='query'?row.query:null]):null;}
function rowScope(row){return {campaignId:String(row.campaignId),groupId:String(row.groupId),criterionId:String(row.criterionId),criterionType:row.criterionType,...(nonempty(row.query)?{query:row.query}:{})};}
function blocked(result,reasons){return {...result,status:'blocked',reasons:[...new Set(reasons)],candidates:[],observations:[],automaticChanges:false};}
/** Historic mature selected-goal CPA + recent observed search-position deterioration, not a bidding engine. */
export function searchOpportunities(history,recent,policy,positionsDataset) {
  const h=inspectDataset(history),r=inspectDataset(recent);
  validatePolicy(history,policy);
  requireValue(numeric(policy.minHistoricalConversions)&&policy.minHistoricalConversions>0,'minHistoricalConversions must be positive');
  if(policy.positionDrop!==undefined)requireValue(numeric(policy.positionDrop)&&policy.positionDrop>0,'positionDrop must be positive');
  const result={accountLogin:history.accountLogin,goalId:policy.goalId,historyPeriod:history.period,recentPeriod:recent.period,historyMature:isMature(h,policy),recentMature:isMature(r,policy),scope:history.source.scope??null,sourceEvidence:[history.source.evidence,recent.source.evidence],meaning:'Selected goal achievements are not verified paid customers or qualified leads. Observed positions/CPA do not prove a causal improvement or justify a budget change.'};
  const comparison=compareMetadata(history,recent);
  const reasons=[...comparison.reasons];
  if(!['query','criterion'].includes(history.source.grain))reasons.push('query_or_criterion_grain_required');
  for(const d of [history,recent]){const problem=proofOfSearch(d,policy);if(problem)reasons.push(problem);}
  if(!result.historyMature)reasons.push('history_conversion_lag');
  if(!history.rows.length||!recent.rows.length)reasons.push('no_export_rows');
  if(reasons.length)return blocked(result,reasons);
  let premium={status:'not_provided',reasons:[],index:new Map()};
  if(positionsDataset) {
    const p=compareMetadata(recent,positionsDataset,{samePeriod:true,allowDifferentGrain:true});
    const pr=[...p.reasons];
    if(positionsDataset.source.grain!=='criterion')pr.push('position_dataset_requires_criterion_grain');
    const problem=proofOfSearch(positionsDataset,policy);if(problem)pr.push(problem);
    if(pr.length) premium={status:'blocked',reasons:[...new Set(pr)],index:new Map()};
    else {
      const idx=new Map();
      for(const row of positionsDataset.rows) {
        const k=conditionKey(row);if(!k)continue;
        requireValue(!idx.has(k),'Duplicate position condition');
        idx.set(k,{condition:rowScope(row),premiumShare:numeric(row.premiumImpressions)&&row.impressions>0?row.premiumImpressions/row.impressions:null,premiumImpressions:row.premiumImpressions??null,impressions:row.impressions??null,rowId:row.rowId,evidence:positionsDataset.source.evidence,scope:'condition_not_query'});
      }
      premium={status:'comparable',reasons:[],index:idx};
    }
  }
  function index(dataset){const map=new Map();for(const row of dataset.rows){const key=rowKey(row,dataset.source.grain);if(key===null)continue;requireValue(!map.has(key),'Duplicate search join key');map.set(key,row);}return map;}
  const hi=index(history), ri=index(recent), candidates=[], observations=[];
  for(const [key,old] of hi) {
    const now=ri.get(key), scope=rowScope(old), oldM=metrics([old],policy.goalId), historicalPosition=position(old.avgImpressionPosition);
    const goalKnown=oldM.goalResults!==null;
    const exactEvidence={historyRowId:old.rowId,recentRowId:now?.rowId??null,history:history.source.evidence,recent:recent.source.evidence};
    if(!now){observations.push({scope,status:'recent_row_absent',why:'No matching recent query/condition row; absence is not zero or loss of position.',history:oldM,recent:null,evidence:exactEvidence});continue;}
    const nowM=metrics([now],policy.goalId), recentPosition=position(now.avgImpressionPosition), delta=historicalPosition!==null&&recentPosition!==null?recentPosition-historicalPosition:null;
    const base={scope,history:oldM,recent:nowM,historicalPosition,recentPosition,positionDelta:delta,conditionPremium:premium.index.get(conditionKey(now))??null,evidence:exactEvidence};
    const why=[];
    if(!goalKnown)why.push('historical_selected_goal_unknown');
    else if(oldM.goalResults<policy.minHistoricalConversions)why.push('insufficient_historical_goal_results');
    if(oldM.clicks===null||oldM.impressions===null||oldM.clicks<policy.minClicks||oldM.impressions<policy.minImpressions)why.push('insufficient_historical_volume');
    if(oldM.cpa===null||oldM.cpa>policy.targetCpa)why.push('historical_cpa_unknown_or_above_agreed_target');
    if(nowM.impressions===null||nowM.impressions<policy.minImpressions)why.push('insufficient_recent_impressions');
    if(delta===null)why.push('position_unavailable');
    else if(delta<=0)why.push('no_position_deterioration');
    if(policy.positionDrop===undefined)why.push('position_drop_threshold_not_specified');
    else if(delta!==null&&delta>0&&delta<policy.positionDrop)why.push('position_drop_below_threshold');
    // Recent performance is a guard, not a prerequisite for observing past effectiveness.
    if(why.length){observations.push({...base,status:'not_candidate',why});continue;}
    const caveats=[];
    if(!result.recentMature)caveats.push('recent_conversion_lag');
    if(nowM.goalResults===null)caveats.push('recent_selected_goal_unknown');
    if(nowM.clicks===null||nowM.clicks<policy.minClicks)caveats.push('insufficient_recent_click_volume');
    if(nowM.cpa!==null&&nowM.cpa>policy.targetCpa)caveats.push('recent_cpa_above_agreed_target');
    if(nowM.goalResults===0)caveats.push('recent_recorded_zero_verify_delivery');
    caveats.push('current_budget_and_strategy_not_verified','crm_quality_and_incrementality_not_verified');
    candidates.push({...base,status:'investigate',why:['mature_historical_selected_goal_cpa_within_agreed_target','observed_recent_search_position_deterioration'],caveats,
      action:'Read current campaign eligibility, auction/traffic volume, budget, strategy, CRM quality and landing first. Compare bounded scenarios under agreed economics; no automatic bid or budget increase.'});
  }
  for(const [key,row] of ri)if(!hi.has(key))observations.push({scope:rowScope(row),status:'historical_row_absent',why:'No matching historical row; absence is not zero.',history:null,recent:metrics([row],policy.goalId),evidence:{historyRowId:null,recentRowId:row.rowId,history:history.source.evidence,recent:recent.source.evidence}});
  // Deterministic rank: largest observed deterioration, then historical outcomes.
  candidates.sort((a,b)=>b.positionDelta-a.positionDelta||b.history.goalResults-a.history.goalResults||JSON.stringify(a.scope).localeCompare(JSON.stringify(b.scope)));
  return {...result,status:'ok',positions:{status:premium.status,reasons:premium.reasons,scope:'Condition level only; premium share is not per query or share of available auctions.'},candidates,observations,automaticChanges:false};
}
