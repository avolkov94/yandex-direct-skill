// Browser-first, read-only negative keyword review. Lexical approximation only:
// no stemming, server-side matching, automatic blacklist, or predicted savings.
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.trim().length > 0;
const id = x => (typeof x === 'number' && Number.isSafeInteger(x) && x > 0) || (typeof x === 'string' && /^[1-9]\d*$/.test(x));
const key = x => String(x);
const equalId = (a,b) => id(a) && id(b) && key(a) === key(b);
const metric = x => x == null || (typeof x === 'number' && Number.isFinite(x) && x >= 0);
const own = (o,k) => Object.hasOwn(o,k);
function need(ok, message) { if (!ok) throw Error(message); }
function date(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value+'T00:00:00Z')) && new Date(value+'T00:00:00Z').toISOString().slice(0,10) === value;
}
const zonedTime = x => typeof x === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(x) && Number.isFinite(Date.parse(x));
const words = s => (String(s).normalize('NFKC').toLowerCase().replace(/ё/g,'е').match(/[\p{L}\p{N}]+/gu) || []);
function multisetSubset(needle, haystack) {
  const count = new Map();
  for (const w of haystack) count.set(w,(count.get(w)||0)+1);
  return needle.every(w=>{const n=count.get(w)||0; if (n===0) return false; count.set(w,n-1);return true;});
}
function ordered(needle, haystack) {
  let index=0;
  for (const value of haystack) if (value===needle[index]) index++;
  return index===needle.length;
}
function phraseSpec(phrase) {
  const raw=phrase.trim(), tokens=words(raw);
  need(tokens.length>0, 'Минус-фраза: пустое лексическое содержание');
  // Only fully wrapped simple quote/order forms have a reliable local
  // count/order check. Mixed operators remain uncertain even if words match.
  const quoted=/^"[^"\[\]()+!|*{}]+"$/u.test(raw);
  const bracketed=/^\[[^"\[\]()+!|*{}]+\]$/u.test(raw);
  const operator=/[^\p{L}\p{N}\s]/u.test(raw);
  return {raw,tokens,quoted,bracketed,operator};
}
function matchLexical(spec, query, {ignoreConstraints=false}={}) {
  const queryWords=words(query);
  if (!queryWords.length) return 'partial'; // missing/unreadable search query
  const contains=multisetSubset(spec.tokens,queryWords);
  if (contains) {
    if (!ignoreConstraints && spec.quoted && queryWords.length!==spec.tokens.length) return 'none';
    if (!ignoreConstraints && spec.bracketed && !ordered(spec.tokens,queryWords)) return 'none';
    return 'full';
  }
  return spec.tokens.some(w=>queryWords.includes(w)) ? 'partial' : 'none';
}
const activeStates = new Set(['ON','ACTIVE','ENABLED']);
const inactiveStates = new Set(['OFF','PAUSED','SUSPENDED','ARCHIVED','DELETED']);
function state(fields) {
  if (typeof fields.active==='boolean') return fields.active ? 'active':'inactive';
  const s=typeof fields.state==='string' ? fields.state.toUpperCase() : typeof fields.status==='string' ? fields.status.toUpperCase():null;
  return activeStates.has(s) ? 'active': inactiveStates.has(s) ? 'inactive':'unknown';
}
function negatives(fields) {
  const missing=[];
  const values=[];
  for (const name of ['negativeKeywords','sharedNegativeKeywords']) {
    const list=fields?.[name];
    if (!Array.isArray(list) || !list.every(text)) missing.push(name);
    else for (const phrase of list) {
      // Bad/unknown input cannot be treated as an empty exclusion list.
      if (!words(phrase).length) missing.push(name);
      else values.push(phrase);
    }
  }
  return {values,missing};
}
function snapshotObjects(snapshot) {
  need(isObject(snapshot.entities),'Снимок: нужны entities');
  for(const [entityKey,e] of Object.entries(snapshot.entities)) {
    need(isObject(e) && ['campaign','group','ad','keyword'].includes(e.type) && id(e.id) && id(e.campaignId) && entityKey===e.type+':'+key(e.id) && isObject(e.fields),
      'Снимок: некорректный объект '+entityKey);
    if(e.type==='campaign') need(equalId(e.campaignId,e.id),'Снимок: неверный ID кампании');
  }
  return snapshot.entities;
}
function buildGroupContext(entities,campaignId,groupId,snapshot) {
  const campaign=entities['campaign:'+key(campaignId)], group=entities['group:'+key(groupId)];
  const problems=[];
  if(!campaign) problems.push('campaign_not_read');
  if(!group) problems.push('group_not_read');
  if(group && !equalId(group.campaignId,campaignId)) problems.push('group_campaign_mismatch');
  const cn=negatives(campaign?.fields), gn=negatives(group?.fields);
  if(cn.missing.length) problems.push(...cn.missing.map(name=>'campaign_'+name+'_unread'));
  if(gn.missing.length) problems.push(...gn.missing.map(name=>'group_'+name+'_unread'));
  if(group?.fields.keywordsComplete!==true) problems.push('active_keyword_inventory_unconfirmed');
  // Completeness must be explicitly verified for this group's full list, not
  // inferred from the presence of a few exported keyword entities.
  const keywordObjects=Object.values(entities).filter(e=>e.type==='keyword' &&
    equalId(e.campaignId,campaignId) && equalId(e.groupId ?? e.fields.groupId,groupId));
  const keywords=[], unresolved=[];
  for(const e of keywordObjects) {
    const s=state(e.fields);
    if(s==='inactive') continue;
    const phrase=e.fields.keyword ?? e.fields.phrase ?? e.fields.text;
    if(s==='unknown' || !text(phrase) || !words(phrase).length) {
      unresolved.push(key(e.id));
      continue;
    }
    if(phrase.trim()==='---autotargeting') continue;
    keywords.push({id:key(e.id),phrase});
  }
  if(unresolved.length) problems.push('keyword_state_or_phrase_unread');
  // An unassigned keyword may belong to any group of this campaign.
  if(Object.values(entities).some(e=>e.type==='keyword'&&equalId(e.campaignId,campaignId)&&
    !id(e.groupId ?? e.fields.groupId)&&state(e.fields)!=='inactive')) problems.push('keyword_group_unread');
  if(snapshot.coverage?.gaps?.some(g=>{
    const e=entities[g.key]; return g.key==='campaign:'+key(campaignId)||g.key==='group:'+key(groupId)||
      (e?.type==='keyword'&&equalId(e.campaignId,campaignId)&&equalId(e.groupId??e.fields.groupId,groupId));
  })) problems.push('snapshot_scope_gap');
  return {keywords,unresolved,existing:[...new Set([...cn.values,...gn.values])],problems:[...new Set(problems)]};
}
function validate(dataset,snapshot,request) {
  need(isObject(dataset) && dataset.schemaVersion===1 && text(dataset.accountLogin) && isObject(dataset.period) &&
    date(dataset.period.from) && date(dataset.period.to) && dataset.period.from<=dataset.period.to && zonedTime(dataset.asOf) &&
    text(dataset.timezone) && text(dataset.attribution) && text(dataset.currency) && text(dataset.vat),
    'Экспорт: неверный паспорт данных');
  need(isObject(dataset.source) && dataset.source.type==='browser_export' && dataset.source.grain==='query' &&
    typeof dataset.source.complete==='boolean' && text(dataset.source.evidence), 'Экспорт: нужен browser_export зерна query с evidence и complete');
  need(Array.isArray(dataset.goalIds) && dataset.goalIds.every(text) && new Set(dataset.goalIds).size===dataset.goalIds.length,
    'Экспорт: нужны уникальные строковые goalIds');
  need(Array.isArray(dataset.rows),'Экспорт: нет rows');
  const rows=new Set();
  for(const row of dataset.rows) {
    need(isObject(row) && (text(row.rowId)||id(row.rowId)) && !rows.has(key(row.rowId)) && id(row.campaignId) &&
      id(row.groupId) && typeof row.query==='string' && (!own(row,'criterionId') || row.criterionId==null || id(row.criterionId)) &&
      ['cost','clicks','impressions'].every(a=>metric(row[a])) && (!own(row,'goals') || row.goals==null || isObject(row.goals)) &&
      (!isObject(row.goals)||Object.values(row.goals).every(metric)), 'Экспорт: неверная строка либо повтор rowId');
    rows.add(key(row.rowId));
  }
  need(isObject(snapshot) && snapshot.accountLogin===dataset.accountLogin && zonedTime(snapshot.capturedAt) && text(snapshot.evidence),
    'Снимок: другой аккаунт, отсутствует capturedAt/evidence');
  const entities=snapshotObjects(snapshot);
  need(isObject(request)&& request.accountLogin===dataset.accountLogin&&date(request.evaluateOn)&&Array.isArray(request.candidates)&&request.candidates.length>0,
    'Кандидаты: проверьте аккаунт, evaluateOn и candidates');
  if(request.period!==undefined) need(isObject(request.period) && request.period.from===dataset.period.from && request.period.to===dataset.period.to,
    'Кандидаты: исторический период отличается от экспорта');
  const candidates=[], seen=new Set();
  for(const c of request.candidates) {
    need(isObject(c) && text(c.id) && !seen.has(c.id) && ['campaign','group'].includes(c.scope) && id(c.campaignId) &&
      (c.scope==='group' ? id(c.groupId) : !own(c,'groupId')) && text(c.phrase) &&
      (!own(c,'variantOf') || text(c.variantOf)), 'Кандидат: уникальный id, phrase, явный scope и ID обязательны');
    if(c.scope==='group') {
      const group=entities['group:'+key(c.groupId)];
      if(group) need(equalId(group.campaignId,c.campaignId),'Кандидат: группа принадлежит другой кампании');
    }
    seen.add(c.id); candidates.push({...c,spec:phraseSpec(c.phrase)});
  }
  for(const c of candidates) if(c.variantOf) {
    const original=candidates.find(x=>x.id===c.variantOf);
    need(original && original.id!==c.id && original.scope===c.scope && equalId(original.campaignId,c.campaignId) &&
      (c.scope==='campaign'||equalId(original.groupId,c.groupId)),'Кандидат: вариант должен ссылаться на другую фразу с тем же scope');
  }
  return {entities,candidates};
}
function outcome(row,goalIds) {
  const raw=row.goals||{};
  const goals=Object.fromEntries(goalIds.map(g=>[g,own(raw,g) ? raw[g]??null : null]));
  const positive=goalIds.filter(g=>goals[g]>0);
  // Even an extra explicitly observed real outcome is a reason for protection,
  // not proof of attribution or a new counted lead.
  const extra=['realLeads','qualifiedLeads','appointments','sales','revenue'].filter(k=>typeof row[k]==='number'&&row[k]>0);
  return {goals,positive,extra,unknown:goalIds.length===0||goalIds.some(g=>goals[g]===null)};
}
const rounded=n=>Math.round((n+Number.EPSILON)*1e9)/1e9;
function metrics(rows,goalIds) {
  const values={};
  const knownSums={},unknownRows={};
  const cols=['impressions','clicks','cost',...goalIds.map(g=>'goal:'+g)];
  for(const name of cols) {
    const found=rows.map(r=>name.startsWith('goal:')?(own(r.goals,name.slice(5))?r.goals[name.slice(5)]:null):r[name]);
    const sum=rounded(found.reduce((total,x)=>total+(x??0),0));
    const unknown=found.filter(x=>x==null).length;
    values[name]=unknown ? null:sum;
    knownSums[name]=sum;
    unknownRows[name]=unknown;
  }
  return {rows:rows.length,impressions:values.impressions,clicks:values.clicks,cost:values.cost,
    goals:Object.fromEntries(goalIds.map(g=>[g,values['goal:'+g]])),knownSums,unknownRows};
}
const rank={matched:0,uncertain:1,protected:2};
function separate(rows,goalIds) {
  const byType=Object.fromEntries(Object.keys(rank).map(s=>[s,rows.filter(r=>r.status===s)]));
  return {historical:metrics(rows,goalIds),fullLexical:metrics(rows.filter(r=>r.lexical==='full'),goalIds),
    matched:metrics(byType.matched,goalIds),uncertain:metrics(byType.uncertain,goalIds),protected:metrics(byType.protected,goalIds)};
}
function rowOut(row,goals,lexical,status,reasons,candidateId) {
  return {rowId:row.rowId,campaignId:row.campaignId,groupId:row.groupId,criterionId:row.criterionId??null,
    criterionType:row.criterionType??'unknown',query:row.query,lexical,status,reasons,goals,
    impressions:row.impressions??null,clicks:row.clicks??null,cost:row.cost??null,candidateIds:[candidateId]};
}
function isSearch(value) {
  return typeof value==='string' && /^(?:search|yandex_search|search_network|поиск|поиск яндекса)$/iu.test(value.trim());
}
function combine(previous,row) {
  if(!previous) return row;
  return {...previous,status:rank[row.status]>rank[previous.status]?row.status:previous.status,
    lexical:row.lexical==='full'?'full':previous.lexical,
    reasons:[...new Set([...previous.reasons,...row.reasons])],
    candidateIds:[...new Set([...previous.candidateIds,...row.candidateIds])]};
}
export function negativeImpact(dataset,snapshot,request) {
  const {entities,candidates}=validate(dataset,snapshot,request);
  const afterChange=request.evaluateOn>='2027-02-01';
  const contextCache=new Map(), combined=new Map(), reports=[];
  const context=(campaignId,groupId)=>{
    const mapKey=JSON.stringify([key(campaignId),key(groupId)]);
    if(!contextCache.has(mapKey)) contextCache.set(mapKey,buildGroupContext(entities,campaignId,groupId,snapshot));
    return contextCache.get(mapKey);
  };
  const sharedWarnings=[];
  if(!dataset.source.complete) sharedWarnings.push('incomplete_query_export');
  if(!dataset.goalIds.length) sharedWarnings.push('no_selected_goal');
  for(const candidate of candidates) {
    const rows=[],conflicts=[],groups=new Map();
    const inScope=row=>equalId(row.campaignId,candidate.campaignId) &&
      (candidate.scope==='campaign'||equalId(row.groupId,candidate.groupId));
    for(const e of Object.values(entities)) if(e.type==='group'&&inScope({campaignId:e.campaignId,groupId:e.id}))
      groups.set(key(e.id),e.id);
    for(const row of dataset.rows) if(inScope(row)) groups.set(key(row.groupId),row.groupId);
    if(candidate.scope==='group') groups.set(key(candidate.groupId),candidate.groupId);
    const groupConflicts=new Map(), contextWarnings=[], scopeWarnings=[];
    const scope=dataset.source.scope;
    if(isObject(scope)) {
      if(Array.isArray(scope.campaignIds)&&!scope.campaignIds.some(x=>equalId(x,candidate.campaignId))) scopeWarnings.push('campaign_outside_export_scope');
      if(Array.isArray(scope.groupIds)) {
        if(candidate.scope==='group'&&!scope.groupIds.some(x=>equalId(x,candidate.groupId))) scopeWarnings.push('group_outside_export_scope');
        if(candidate.scope==='campaign'&&[...groups.values()].some(gid=>!scope.groupIds.some(x=>equalId(x,gid)))) scopeWarnings.push('export_scope_partial_campaign');
      }
    }
    if(scopeWarnings.length) contextWarnings.push({campaignId:candidate.campaignId,reasons:scopeWarnings});
    if(!entities['campaign:'+key(candidate.campaignId)]) contextWarnings.push({campaignId:candidate.campaignId,reasons:['campaign_not_read']});
    if(!groups.size) contextWarnings.push({campaignId:candidate.campaignId,reasons:['no_group_inventory_in_scope']});
    for(const groupId of groups.values()) {
      const ctx=context(candidate.campaignId,groupId);
      // Full word intersection, ignoring syntax, is only a potential conflict.
      // The server's operators are not a local set inclusion algorithm.
      const relevant=ctx.keywords.filter(k=>matchLexical(candidate.spec,k.phrase,{ignoreConstraints:true})==='full');
      groupConflicts.set(key(groupId),relevant);
      for(const k of relevant) conflicts.push({campaignId:candidate.campaignId,groupId,keywordId:k.id,keyword:k.phrase,
        potentialRule:afterChange?'whole_conflicting_group_includes_autotargeting':'conflicting_keyword_only',
        certainty:'lexical_warning_only'});
      if(ctx.problems.length) contextWarnings.push({groupId,reasons:ctx.problems});
    }
    for(const row of dataset.rows) {
      if(!inScope(row)) continue;
      const lexical=matchLexical(candidate.spec,row.query);
      if(lexical==='none') continue;
      const ctx=context(candidate.campaignId,row.groupId), out=outcome(row,dataset.goalIds);
      const reasons=[...sharedWarnings,...scopeWarnings,...ctx.problems];
      if(row.network!=null&&!isSearch(row.network)) reasons.push('non_search_or_unidentified_network');
      else if(row.network==null&&isObject(scope)&&scope.network!=null&&!isSearch(scope.network)) reasons.push('non_search_or_unidentified_network');
      if(lexical==='partial') reasons.push('partial_words_or_unread_query_no_full_match');
      if(candidate.spec.operator) reasons.push('operator_semantics_require_ui_check');
      if(out.unknown) reasons.push('goal_unknown_not_zero');
      if(out.positive.length) reasons.push('positive_selected_goal');
      if(out.extra.length) reasons.push('positive_observed_business_metric');
      if(['impressions','clicks','cost'].some(k=>row[k]==null)) reasons.push('missing_historical_metric');
      // Existing negatives that appear to cover an observed query do not mean
      // the historical row is already excluded today; the snapshot may be newer.
      if(ctx.existing.some(phrase=>matchLexical(phraseSpec(phrase),row.query)==='full')) reasons.push('possible_existing_negative_overlap_verify_history_and_operators');
      const currentConflicts=groupConflicts.get(key(row.groupId))||[];
      if(currentConflicts.length) {
        const criterionType=String(row.criterionType??'unknown').toLowerCase();
        if(afterChange) reasons.push('potential_negative_ignored_for_conflicting_group_including_autotargeting');
        else if(criterionType==='keyword'&&currentConflicts.some(k=>equalId(k.id,row.criterionId))) reasons.push('potential_negative_ignored_for_conflicting_keyword');
        else if(criterionType!=='autotargeting'&&(!id(row.criterionId)||criterionType!=='keyword')) reasons.push('criterion_unknown_conflict_cannot_be_excluded');
      }
      const status=(out.positive.length||out.extra.length)?'protected':reasons.length?'uncertain':'matched';
      const checked=rowOut(row,out.goals,lexical,status,[...new Set(reasons)],candidate.id);
      rows.push(checked);
      combined.set(key(row.rowId),combine(combined.get(key(row.rowId)),checked));
    }
    reports.push({id:candidate.id,scope:candidate.scope,campaignId:candidate.campaignId,
      ...(candidate.scope==='group'?{groupId:candidate.groupId}:{}),phrase:candidate.phrase,
      ...(candidate.variantOf?{variantOf:candidate.variantOf}:{}),
      scopedRows:dataset.rows.filter(inScope).length,unmatchedLexicalRows:dataset.rows.filter(inScope).length-rows.length,
      conflicts,contextWarnings,rows,totals:separate(rows,dataset.goalIds)});
  }
  const variants=[];
  for(const candidate of reports) if(candidate.variantOf) {
    const original=reports.find(c=>c.id===candidate.variantOf);
    const originalIds=new Set(original.rows.map(r=>key(r.rowId)));
    const newIds=new Set(candidate.rows.map(r=>key(r.rowId)));
    const additional=candidate.rows.filter(r=>!originalIds.has(key(r.rowId)));
    const removed=original.rows.filter(r=>!newIds.has(key(r.rowId)));
    variants.push({variantId:candidate.id,originalId:original.id,
      additionalRowIds:additional.map(r=>r.rowId),removedRowIds:removed.map(r=>r.rowId),
      additional:separate(additional,dataset.goalIds),removed:separate(removed,dataset.goalIds)});
  }
  const combinedRows=[...combined.values()];
  return {kind:'browser-negative-impact',schemaVersion:1,accountLogin:dataset.accountLogin,
    period:dataset.period,asOf:dataset.asOf,timezone:dataset.timezone,attribution:dataset.attribution,
    goalIds:dataset.goalIds,currency:dataset.currency,vat:dataset.vat,source:dataset.source,
    snapshot:{capturedAt:snapshot.capturedAt,evidence:snapshot.evidence},evaluateOn:request.evaluateOn,
    rule:afterChange?'group_conflict_from_2027-02-01':'keyword_conflict_before_2027-02-01',
    status:sharedWarnings.length||reports.some(r=>r.contextWarnings.length)?'incomplete_evidence':'lexical_review',
    actionAllowed:false,warnings:sharedWarnings,candidates:reports,variants,
    combined:{rows:combinedRows,totals:separate(combinedRows,dataset.goalIds)},
    limitations:[
      'Только указанный исторический экспорт и область его фильтров; это не прогноз и не экономия. Правила минус-фраз поиска нельзя переносить на РСЯ; явно выделенные непоисковые строки остаются неопределёнными.',
      'Лексическое совпадение не является объяснением серверного сопоставления: словоформы, синонимы, семантика, стоп-слова и операторы требуют проверки в Директе.',
      'matched означает только полное буквальное совпадение и отсутствие выбранных наблюдаемых целей на этой строке; это не доказательство нецелевого спроса.',
      'protected отмечает любой положительный показатель цели, включая дробный; unknown не превращается в 0. Цели не складываются в число уникальных заявок/людей.',
      'Конфликт — предупреждение по снимку; подлинный охват проверить в ЕПК «Управлять пересечениями». Для будущей даты снимок нужно обновить.',
      'combined объединяет строки по rowId, а не суммы вариантов; исторический расход нельзя автоматически считать будущей экономией. Запись запрещена этим модулем.',
    ],
  };
}
