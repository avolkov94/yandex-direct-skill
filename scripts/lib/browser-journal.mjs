import { hashObject } from './core.mjs';
import { verifyChange } from './operations.mjs';

// Read-only journal. Browser snapshots, the existing signed-off plan, and
// verification are supplied by the operator. Nothing here contacts Direct.
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.trim().length > 0 && x !== 'НЕ ЗАПОЛНЕНО';
const number = x => typeof x === 'number' && Number.isFinite(x) && x >= 0;
const idKey = x => (typeof x === 'string' || typeof x === 'number') && /^[1-9]\d*$/.test(String(x));
const grains = new Set(['campaign','group','placement','query','criterion','daily']);
const reviewDays = [7,14];
const grainDimensions={campaign:['campaignId'],group:['campaignId','groupId'],placement:['campaignId','placement','network'],query:['campaignId','groupId','query','criterionId','criterionType','network'],criterion:['campaignId','groupId','criterionId','criterionType','network'],daily:['campaignId','date']};
const requiredDimensions={campaign:[],group:['groupId'],placement:['placement','network'],query:['groupId','query'],criterion:['groupId','criterionId','criterionType'],daily:['date']};
const scopeValid=x=>text(x)||obj(x)&&Object.keys(x).length>0;
const DAY = 86400000;
const LIMIT = 365;
function need(ok, message) { if (!ok) throw new Error(message); }
function timestamp(v, name) {
  need(text(v) && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v) && Number.isFinite(Date.parse(v)), `${name}: нужна дата-время с часовым поясом`);
  return Date.parse(v);
}
function day(v, name='Дата') {
  need(text(v) && /^\d{4}-\d{2}-\d{2}$/.test(v), `${name}: нужна YYYY-MM-DD`);
  const n = Date.parse(`${v}T00:00:00Z`);
  need(Number.isFinite(n) && new Date(n).toISOString().slice(0,10) === v, `${name}: некорректная дата`);
  return n;
}
function plus(v, days) { return new Date(day(v) + days * DAY).toISOString().slice(0,10); }
function localDay(iso, timezone) {
  need(text(timezone), 'Нужен часовой пояс отчётов (IANA)');
  const n = timestamp(iso, 'Время');
  let parts;
  try { parts = new Intl.DateTimeFormat('en-CA', {timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(n)); }
  catch { throw new Error('Некорректный часовой пояс отчётов'); }
  const fields = Object.fromEntries(parts.map(p=>[p.type,p.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}
function exact(a,b) { return hashObject(a) === hashObject(b); }
function strictlyJson(value, label) {
  // Avoid ambiguous hashes for NaN, undefined, Dates etc. Files are plain JSON.
  const visit = x => {
    if (x === null || typeof x === 'string' || typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x))) return;
    if (Array.isArray(x)) { need(Object.keys(x).length === x.length, `${label}: неплотный массив`); for (const v of x) visit(v); return; }
    need(obj(x) && [Object.prototype,null].includes(Object.getPrototypeOf(x)), `${label}: требуется обычный JSON`);
    for (const v of Object.values(x)) visit(v);
  };
  visit(value);
}
function signed(payload, field) { strictlyJson(payload,field); return {...structuredClone(payload), [field]:hashObject(payload)}; }
function verifyHash(value, field) {
  need(obj(value), 'Нужен объект журнала');
  strictlyJson(value,field);
  const {[field]:hash,...body} = value;
  need(text(hash) && hash === hashObject(body), `${field}: hash журнала не совпадает (изменён файл)`);
}
function entryId(accountLogin, planHash) { return `change-${hashObject([accountLogin,planHash])}`; }
function windowsFor(changeDay, days, lagDays) {
  need(reviewDays.includes(days), 'Проверка: допустимы только 7 или 14 дней');
  return {days, before:{from:plus(changeDay,-days),to:plus(changeDay,-1)}, after:{from:plus(changeDay,1),to:plus(changeDay,days)},
    dueDate:plus(changeDay,days+lagDays+1)};
}
function verifyJournal(journal) {
  verifyHash(journal,'journalHash');
  need(journal.schemaVersion === 1 && Array.isArray(journal.entries) && Array.isArray(journal.reviews), 'Некорректная версия журнала');
  const entries = new Map();
  for (const entry of journal.entries) {
    verifyHash(entry,'entryHash');
    need(entry.id === entryId(entry.accountLogin,entry.planHash) && !entries.has(entry.id), 'Некорректный или повторный ID изменения');
    entries.set(entry.id,entry);
  }
  const reviews = new Set();
  for (const review of journal.reviews) {
    verifyHash(review,'reviewHash');
    need(entries.get(review.changeId)?.entryHash === review.entryHash && reviewDays.includes(review.days), 'Проверка не относится к записи журнала');
    const key = `${review.changeId}:${review.days}`;
    need(!reviews.has(key),'Повторная проверка в журнале'); reviews.add(key);
  }
  return {entries,reviews};
}
export function createChangeJournal() { return signed({schemaVersion:1,entries:[],reviews:[]},'journalHash'); }
export function appendChange(journal,input,{now}={}) {
  const {entries} = verifyJournal(journal);
  need(obj(input), 'Нужны исходный и конечный снимки, утверждённый план, свидетельство авторизации');
  const {before,plan,after,authorization,appliedAt,timezone,goalId,attribution,currency,vat,grain,filters,lagDays,simultaneousChanges} = input;
  const recordedAt = timestamp(now,'now');
  const verified = verifyChange(before,plan,after);
  need(verified.ok && verified.status === 'snapshot_matches_plan','Снимок после правки не подтверждает план: '+verified.errors.join('; '));
  need(obj(authorization) && authorization.planHash === verified.planHash && text(authorization.evidence), 'Нужно подтверждение согласования точного planHash');
  const applied = timestamp(appliedAt,'appliedAt'), approved = timestamp(authorization.approvedAt,'authorization.approvedAt');
  need(timestamp(before.capturedAt,'before') <= timestamp(plan.createdAt,'plan.createdAt') && timestamp(plan.createdAt,'plan.createdAt') <= approved && approved <= applied && applied <= timestamp(after.capturedAt,'after') && timestamp(after.capturedAt,'after') <= recordedAt,
    'Неверная хронология снимков, согласования, изменения и проверки');
  need(idKey(goalId) && text(attribution) && /^[A-Z]{3}$/.test(currency ?? '') && ['included','excluded'].includes(vat) && grains.has(grain), 'Нужны goalId, attribution, currency, vat и grain');
  need(scopeValid(filters), 'Нужен явный scope отчёта (непустой объект или строка all)');
  strictlyJson(filters,'filters');
  need(Number.isSafeInteger(lagDays) && lagDays >= 0 && lagDays <= LIMIT,`lagDays: целое от 0 до ${LIMIT}`);
  need(Array.isArray(simultaneousChanges) && simultaneousChanges.every(text),'simultaneousChanges: укажите известные параллельные изменения, [] если известных нет');
  const changeDay = localDay(appliedAt,timezone);
  const campaignIds = [...new Set(plan.changes.map(c=>String(before.entities[c.entityKey].campaignId)))].sort();
  const id = entryId(plan.accountLogin,verified.planHash);
  need(!entries.has(id), 'Повторный план: запись уже существует; не добавляем дубль');
  const entry = signed({id,accountLogin:plan.accountLogin,planHash:verified.planHash,beforeHash:verified.beforeHash,afterHash:verified.afterHash,
    evidence:{before:before.evidence,after:after.evidence,authorization:authorization.evidence},
    appliedAt,recordedAt:now,approvedAt:authorization.approvedAt,changeDay,timezone,goalId:String(goalId),attribution,currency,vat,grain,filters,lagDays,
    reason:plan.reason,owner:plan.owner,campaignIds,changedFields:plan.changes.map(c=>({entityKey:c.entityKey,field:c.field})),
    simultaneousChanges:[...simultaneousChanges],windows:reviewDays.map(days=>windowsFor(changeDay,days,lagDays)),
    scopeNote:'Снимки и свидетельство согласования получены от оператора; hash и readback проверены локально. Не подтверждает независимым образом разрешение или полноту выгрузки.'},'entryHash');
  return signed({schemaVersion:1,entries:[...journal.entries,entry],reviews:journal.reviews},'journalHash');
}
export function followupDue(journal,{now}={}) {
  const {reviews} = verifyJournal(journal); timestamp(now,'now');
  return journal.entries.flatMap(entry=>{
    const today=localDay(now,entry.timezone);
    return entry.windows.map(window=>({changeId:entry.id,accountLogin:entry.accountLogin,days:window.days,dueDate:window.dueDate,
      status:reviews.has(`${entry.id}:${window.days}`)?'reviewed':today<window.dueDate?'waiting':today===window.dueDate?'due':'overdue',
      overdueDays:Math.max(0,(day(today)-day(window.dueDate))/DAY),before:window.before,after:window.after}));
  });
}
function filtersOf(dataset) { return dataset.source.scope; }
function checkDataset(dataset,entry,window,now,label) {
  need(obj(dataset) && dataset.schemaVersion === 1 && obj(dataset.source) && dataset.source.type === 'browser_export' && text(dataset.source.evidence),`${label}: нужен нормализованный экспорт браузера`);
  need(dataset.accountLogin === entry.accountLogin,`${label}: другой аккаунт`);
  for (const key of ['timezone','attribution','currency','vat']) need(dataset[key]===entry[key],`${label}: отличается ${key}`);
  need(dataset.source.grain === entry.grain,`${label}: отличается grain`);
  need(scopeValid(filtersOf(dataset)) && exact(filtersOf(dataset),entry.filters),`${label}: source.scope отсутствует или отличается (фильтры/область)`);
  need(Array.isArray(dataset.goalIds) && dataset.goalIds.every(idKey) && new Set(dataset.goalIds.map(String)).size===dataset.goalIds.length && dataset.goalIds.map(String).includes(entry.goalId),`${label}: выбрана другая цель`);
  need(obj(dataset.period),`${label}: не задан период`);
  day(dataset.period.from,`${label}.from`); day(dataset.period.to,`${label}.to`);
  need(dataset.period.from===window.from && dataset.period.to===window.to,`${label}: нужен точный полный сопоставимый период ${window.from}–${window.to}, без дня изменения`);
  const asOf = timestamp(dataset.asOf,`${label}.asOf`);
  need(asOf <= timestamp(now,'now'),`${label}: отчёт из будущего`);
  need(Array.isArray(dataset.rows),`${label}: нет rows`);
  need(typeof dataset.source.complete==='boolean',`${label}: не указана полнота`);
  const seen=new Set(), dimensionKeys=new Set(), campaignSet=new Set(), dateKeys=new Set(), rows=[];
  for (const row of dataset.rows) {
    need(obj(row) && text(row.rowId) && idKey(row.campaignId),`${label}: неверная строка`);
    need(!seen.has(row.rowId),`${label}: повтор rowId`); seen.add(row.rowId);
    for (const key of requiredDimensions[entry.grain]) need(key.endsWith('Id')?idKey(row[key]):text(row[key]),`${label}: нет измерения ${key}`);
    if(entry.grain==='daily') {day(row.date,`${label}.date`);need(row.date>=window.from&&row.date<=window.to,`${label}: дата строки вне периода`);}
    const dimKey=JSON.stringify(grainDimensions[entry.grain].map(key=>row[key]==null?null:String(row[key])));
    need(!dimensionKeys.has(dimKey),`${label}: повтор комбинации измерений grain`);dimensionKeys.add(dimKey);
    if (!entry.campaignIds.includes(String(row.campaignId))) continue;
    if(entry.grain==='daily')dateKeys.add(`${row.campaignId}:${row.date}`);
    campaignSet.add(String(row.campaignId));
    need(obj(row.goals),`${label}: отсутствует объект целей`);
    for(const key of ['impressions','clicks','cost']) need(row[key]===null || row[key]===undefined || number(row[key]),`${label}: ${key} должен быть неотрицательным числом или null`);
    const selected=row.goals[entry.goalId]; need(selected===null || selected===undefined || number(selected),`${label}: неверное число целевых действий`);
    rows.push(row);
  }
  const gaps=[];
  if(!dataset.source.complete) gaps.push(`${label}: выгрузка неполная`);
  const absent=entry.campaignIds.filter(id=>!campaignSet.has(id));
  if(absent.length) gaps.push(`${label}: нет явных строк кампаний ${absent.join(', ')}; отсутствие строки не равно нулю`);
  if(entry.grain==='daily'&&entry.campaignIds.some(id=>{for(let date=window.from;date<=window.to;date=plus(date,1))if(!dateKeys.has(`${id}:${date}`))return true;return false;}))gaps.push(`${label}: не все дни каждой затронутой кампании представлены явно`);
  if(localDay(dataset.asOf,entry.timezone)<plus(window.to,entry.lagDays+1)) gaps.push(`${label}: данные на момент выгрузки ещё незрелые с учётом лага`);
  if(rows.some(row=>!number(row.goals[entry.goalId]))) gaps.push(`${label}: результат выбранной цели неизвестен хотя бы в одной строке`);
  if(rows.some(row=>!number(row.cost)||!number(row.clicks)||!number(row.impressions))) gaps.push(`${label}: расход, клики или показы неизвестны`);
  return {rows,gaps,goalIds:dataset.goalIds.map(String).sort()};
}
function total(rows,key){
  if(!rows.length || rows.some(row=>!number(key(row))))return null;
  const n=rows.reduce((sum,row)=>sum+key(row),0);
  need(Number.isFinite(n),'Сумма метрики вышла за допустимый диапазон'); return n;
}
const divide=(a,b)=>a===null||b===null||b<=0?null:a/b;
function metrics(rows,goalId){
  const impressions=total(rows,r=>r.impressions),clicks=total(rows,r=>r.clicks),cost=total(rows,r=>r.cost),goalActions=total(rows,r=>r.goals[goalId]);
  return {impressions,clicks,cost,goalActions,costPerGoal:divide(cost,goalActions),goalRate:divide(goalActions,clicks),ctr:divide(clicks,impressions),avgCpc:divide(cost,clicks)};
}
function confounding(journal,entry,window,now){
  const issues=[...entry.simultaneousChanges];
  for(const other of journal.entries) if(other.id!==entry.id && other.accountLogin===entry.accountLogin && other.campaignIds.some(id=>entry.campaignIds.includes(id)) && timestamp(other.appliedAt,'appliedAt')<=timestamp(now,'now')){
    const when=localDay(other.appliedAt,entry.timezone);
    if(when>=window.before.from && when<=window.after.to) issues.push(`Другая запись ${other.id}, ${when}: ${other.reason}`);
  }
  return issues;
}
export function evaluateChange(journal,id,beforeDataset,afterDataset,{days,now}={}) {
  const {entries}=verifyJournal(journal); const entry=entries.get(id);
  need(entry,'Изменение не найдено'); timestamp(now,'now');
  const window=entry.windows.find(w=>w.days===days); need(window,'Проверка: допустимы только 7 или 14 дней');
  const today=localDay(now,entry.timezone);
  const base={changeId:id,entryHash:entry.entryHash,days,window,accountLogin:entry.accountLogin,scope:{level:'campaign',campaignIds:entry.campaignIds},goalId:entry.goalId,
    outcomeLabel:'Срабатывания выбранной цели, не подтверждённые заявки, продажи или выручка',
    interpretation:'Описательное сравнение до/после; причинный эффект не установлен. Для изменения цели, стратегии или сезонности необходим отдельный анализ.',
    attribution:entry.attribution,currency:entry.currency,vat:entry.vat,grain:entry.grain,timezone:entry.timezone,evaluatedAt:now};
  if(today<window.dueDate)return {...base,status:'not_due',reasons:[`Окно ещё не зрелое. Первая дата проверки: ${window.dueDate}`],confounders:[],before:null,after:null,delta:null};
  const b=checkDataset(beforeDataset,entry,window.before,now,'До'), a=checkDataset(afterDataset,entry,window.after,now,'После');
  need(exact(a.goalIds,b.goalIds),'Периоды содержат разные наборы целей');
  const reasons=[...b.gaps,...a.gaps], confounders=confounding(journal,entry,window,now);
  if(reasons.length)return {...base,status:'insufficient_data',reasons,confounders,before:null,after:null,delta:null};
  const before=metrics(b.rows,entry.goalId),after=metrics(a.rows,entry.goalId);
  const delta=Object.fromEntries(Object.keys(before).map(key=>[key,{absolute:before[key]===null||after[key]===null?null:after[key]-before[key],percent:before[key]===null||before[key]===0||after[key]===null?null:(after[key]-before[key])/before[key]*100}]));
  const metricReasons=[];
  if(before.goalActions===0||after.goalActions===0)metricReasons.push('CPA не определена для периода с нулём срабатываний цели; не заменять нулевой или бесконечной ценой.');
  if(before.clicks===0||after.clicks===0)metricReasons.push('При нуле кликов CVR и средняя цена клика не определены.');
  if(confounders.length)metricReasons.push('Зафиксированы дополнительные изменения; результат нельзя отнести к одной правке.');
  return {...base,status:confounders.length?'compared_with_confounders':'compared',reasons:metricReasons,confounders,before,after,delta,
    evidence:{before:beforeDataset.source.evidence,after:afterDataset.source.evidence,beforeHash:hashObject(beforeDataset),afterHash:hashObject(afterDataset)}};
}
// Persist only a completed descriptive comparison. Incomplete reviews stay due.
export function recordChangeReview(journal,id,beforeDataset,afterDataset,options={}){
  const {reviews}=verifyJournal(journal);
  need(!reviews.has(`${id}:${options.days}`),'Проверка уже записана, дубль запрещён');
  const evaluation=evaluateChange(journal,id,beforeDataset,afterDataset,options);
  need(['compared','compared_with_confounders'].includes(evaluation.status),'Невозможно закрыть проверку: '+evaluation.reasons.join('; '));
  const review=signed({changeId:id,entryHash:evaluation.entryHash,days:options.days,evaluation},'reviewHash');
  return signed({schemaVersion:1,entries:journal.entries,reviews:[...journal.reviews,review]},'journalHash');
}
