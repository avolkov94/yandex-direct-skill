import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readWorkbook } from './xlsx-reader.mjs';

// Browser exports only. No network, tokens, browser session, or write calls.
const sha = data => createHash('sha256').update(data).digest('hex');
const nonempty = x => typeof x === 'string' && x.trim() !== '';
const idPattern = /^[1-9]\d*$/;
const GRAINS = new Set(['campaign','group','placement','query','criterion','daily']);
const MISSING = /^(?:|—|–|--|-)$/u;
const DIMENSIONS = ['campaignId','groupId','criterionId','criterionType','query','placement','network','date'];
const MEASURES = ['impressions','clicks','cost','avgImpressionPosition','avgClickPosition','premiumImpressions','avgTrafficVolume'];
const canonical = x => Array.isArray(x) ? x.map(canonical) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])) : x;
function assert(condition, message) { if (!condition) throw new Error('browser-import: '+message); }
function day(s) { return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s+'T00:00:00Z')) && new Date(s+'T00:00:00Z').toISOString().slice(0,10) === s; }
function instant(s) { return typeof s === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s)); }
function text(v) { return String(v ?? '').trim(); }

export function parseDelimited(raw, delimiter) {
  assert(['\t',';',','].includes(delimiter), 'явно задайте delimiter (tab, ; или ,)');
  raw=raw.replace(/^\uFEFF/,''); const rows=[]; let row=[], cell='', quoted=false, closed=false;
  for(let i=0;i<raw.length;i++) {
    const c=raw[i];
    if(quoted) { if(c==='"') { if(raw[i+1]==='"'){cell+='"';i++;} else {quoted=false;closed=true;} } else cell+=c; continue; }
    if(c==='"') { assert(cell===''&&!closed,'неправильные кавычки'); quoted=true; continue; }
    if(c===delimiter){row.push(cell);cell='';closed=false;continue;}
    if(c==='\r'||c==='\n'){if(c==='\r'&&raw[i+1]==='\n')i++;row.push(cell);rows.push(row);row=[];cell='';closed=false;continue;}
    assert(!closed,'символ после закрывающей кавычки');cell+=c;
  }
  assert(!quoted,'незакрытые кавычки');if(cell!==''||row.length||closed){row.push(cell);rows.push(row);} return rows;
}
function number(v, decimalSeparator, label, {nullable=false,integer=false}={}) {
  let t=text(v).replace(/[\u00A0\u202F ]/g,'');
  if(MISSING.test(t)){assert(nullable,`${label}: показатель не прочитан`);return null;}
  if(decimalSeparator===',') {assert(!t.includes('.'),`${label}: неверный десятичный разделитель`); t=t.replace(',','.');}
  else assert(!t.includes(','),`${label}: неверный десятичный разделитель`);
  assert(/^\d+(?:\.\d+)?$/.test(t),`${label}: некорректное число`);
  const n=Number(t);assert(Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER&&(!integer||Number.isSafeInteger(n)),`${label}: вне допустимого диапазона`);return n;
}
function validateManifest(m) {
  assert(m && m.schemaVersion===1 && nonempty(m.accountLogin),'нужны schemaVersion=1 и accountLogin');
  assert(day(m.period?.from)&&day(m.period?.to)&&m.period.from<=m.period.to,'неверный период');
  assert(instant(m.asOf)&&nonempty(m.timezone),'нужны asOf с зоной и timezone');
  let localDate;try{const parts=new Intl.DateTimeFormat('en-CA',{timeZone:m.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(m.asOf));localDate=['year','month','day'].map(k=>parts.find(p=>p.type===k).value).join('-');}catch{throw Error('browser-import: неверный часовой пояс');}
  assert(m.period.to<=localDate,'период отчёта в будущем относительно asOf');
  assert(nonempty(m.attribution)&&/^[A-Z]{3}$/.test(m.currency)&&['included','excluded'].includes(m.vat),'нужны attribution, ISO currency, vat included/excluded');
  assert(Array.isArray(m.goalIds)&&m.goalIds.every(x=>typeof x==='string'&&idPattern.test(x))&&new Set(m.goalIds).size===m.goalIds.length,'goalIds должны быть уникальными строковыми ID');
  assert(m.source&&m.source.type==='browser_export'&&nonempty(m.source.evidence)&&GRAINS.has(m.source.grain),'нужен источник browser_export, evidence и поддерживаемая grain');
  assert((nonempty(m.source.scope)||m.source.scope&&typeof m.source.scope==='object'&&!Array.isArray(m.source.scope)&&Object.keys(m.source.scope).length>0),'источник должен содержать явный scope');
  assert(typeof m.source.complete==='boolean','нужен явный complete из выгрузки');
  assert(m.columns&&typeof m.columns==='object'&&!Array.isArray(m.columns),'нужна карта колонок');
  assert(['.',','].includes(m.decimalSeparator)&&[1,1000000].includes(m.moneyScale),'нужны decimalSeparator и moneyScale 1/1000000');
  assert(Number.isSafeInteger(m.headerRow)&&m.headerRow>=1,'headerRow 1-based обязателен');
  assert(Number.isSafeInteger(m.dataEndRow)&&m.dataEndRow>=m.headerRow,'dataEndRow — последняя строка данных, без итогов');
  const all=Object.entries(m.columns).filter(([k])=>k!=='goals');assert(all.every(([k,v])=>[...DIMENSIONS,...MEASURES].includes(k)&&nonempty(v)),'неизвестное поле карты колонок');
  const g=m.columns.goals??{};assert(g&&typeof g==='object'&&!Array.isArray(g)&&Object.keys(g).length===m.goalIds.length&&m.goalIds.every(x=>nonempty(g[x])),'каждая выбранная цель требует отдельной колонки');
  const values=[...all.map(([,v])=>v),...Object.values(g)];assert(new Set(values).size===values.length,'одна колонка не может иметь несколько значений');
  for(const k of ['campaignId','impressions','clicks','cost']) assert(nonempty(m.columns[k]),'нет обязательной колонки '+k);
  const requiredByGrain={group:['groupId'],placement:['placement','network'],query:['groupId','query'],criterion:['groupId','criterionId','criterionType'],daily:['date'],campaign:[]};
  for(const k of requiredByGrain[m.source.grain])assert(nonempty(m.columns[k]),'для grain '+m.source.grain+' нужна '+k);
  // Reject unexpected dimensions that can silently change the grain; query allows criterion metadata and network.
  const allowedByGrain={campaign:['campaignId'],group:['campaignId','groupId'],placement:['campaignId','placement','network'],query:['campaignId','groupId','criterionId','criterionType','query','network'],criterion:['campaignId','groupId','criterionId','criterionType','network'],daily:['campaignId','date']};
  for(const k of DIMENSIONS)if(m.columns[k])assert(allowedByGrain[m.source.grain].includes(k),`${k} меняет выбранный grain`);
}
function summarize(rows,goalIds) {const out={impressions:0,clicks:0,cost:0,goals:{}}; for(const k of goalIds)out.goals[k]=0; for(const row of rows){out.impressions+=row.impressions;out.clicks+=row.clicks;out.cost+=row.cost;for(const k of goalIds)out.goals[k]=out.goals[k]===null||row.goals[k]===null?null:out.goals[k]+row.goals[k];}return out;}
export function importBrowserRows(rows, manifest, rawHash) {
  validateManifest(manifest);const m=manifest;assert(Array.isArray(rows)&&m.dataEndRow<=rows.length,'недостаточно строк в исходном файле');
  const header=rows[m.headerRow-1].map(text);assert(header.length>0&&new Set(header.filter(nonempty)).size===header.filter(nonempty).length,'неоднозначные названия в заголовке');
  const mapped={};for(const [field,name] of Object.entries(m.columns)){if(field==='goals')continue;const i=header.indexOf(name);assert(i>=0,'колонка не найдена: '+name);mapped[field]=i;}
  const goalCol=Object.fromEntries(m.goalIds.map(id=>{const i=header.indexOf(m.columns.goals[id]);assert(i>=0,'колонка цели '+id+' не найдена');return[id,i];}));
  const seen=new Set(), normalized=[];const perGrain={campaign:['campaignId'],group:['campaignId','groupId'],placement:['campaignId','placement','network'],query:['campaignId','groupId','query','criterionId','criterionType','network'],criterion:['campaignId','groupId','criterionId','criterionType','network'],daily:['campaignId','date']};
  for(let idx=m.headerRow;idx<m.dataEndRow;idx++){
    const raw=rows[idx];assert(Array.isArray(raw)&&raw.some(v=>text(v)!==''),`строка ${idx+1}: пустая строка внутри данных`);
    const row={};for(const field of DIMENSIONS)if(Object.hasOwn(mapped,field)){
      const val=text(raw[mapped[field]]);const optional=['criterionId','criterionType','network'].includes(field)&&m.source.grain==='query'||field==='network'&&m.source.grain==='criterion';
      if(MISSING.test(val)){assert(optional,`строка ${idx+1}: нет ${field}`);row[field]=null;continue;}
      if(field.endsWith('Id'))assert(idPattern.test(val),`строка ${idx+1}: нет точного ID ${field}`);
      if(field==='date')assert(day(val)&&val>=m.period.from&&val<=m.period.to,`строка ${idx+1}: дата вне периода`);
      row[field]=val;
    }
    for(const field of MEASURES)if(Object.hasOwn(mapped,field))row[field]=number(raw[mapped[field]],m.decimalSeparator,`строка ${idx+1} ${field}`,{nullable:!['cost','clicks','impressions'].includes(field),integer:['clicks','impressions','premiumImpressions'].includes(field)});
    row.cost/=m.moneyScale;assert(row.premiumImpressions==null||row.premiumImpressions<=row.impressions,`строка ${idx+1}: premium impressions > impressions`);
    row.goals=Object.fromEntries(m.goalIds.map(id=>[id,number(raw[goalCol[id]],m.decimalSeparator,`строка ${idx+1}, цель ${id}`,{nullable:true})]));
    const key=JSON.stringify(perGrain[m.source.grain].map(k=>row[k]??null));assert(!seen.has(key),`строка ${idx+1}: дублирующийся grain, проверьте фильтры и разрезы`);seen.add(key);row.rowId=sha(key);normalized.push(row);
  }
  const totals=summarize(normalized,m.goalIds),gaps=[];
  if(!m.source.complete)gaps.push('источник отмечен неполным');
  if(!Number.isSafeInteger(m.source.expectedRows)||m.source.expectedRows!==normalized.length)gaps.push('число строк не сверено или не совпадает');
  const expected=m.source.expectedTotals;
  for(const k of ['impressions','clicks','cost'])if(typeof expected?.[k]!=='number'||!Number.isFinite(expected[k])||expected[k]<0||Math.abs(expected[k]-totals[k])>(k==='cost'?0.0100000001:0))gaps.push('контрольный итог не сверён: '+k);
  const goalCoverage={};for(const k of m.goalIds){const v=expected?.goals?.[k];if(totals.goals[k]===null&&v===null){goalCoverage[k]='unknown';continue;} const ok=typeof v==='number'&&Number.isFinite(v)&&v>=0&&totals.goals[k]!==null&&Math.abs(v-totals.goals[k])<=1e-7;goalCoverage[k]=ok?'verified':'mismatch';if(!ok)gaps.push('контрольный итог цели не подтверждён: '+k);}
  const source={...m.source,complete:gaps.length===0,rawSha256:rawHash,manifestSha256:sha(JSON.stringify(canonical(m))),rowCount:normalized.length,totals,goalCoverage,gaps};
  const dataset={schemaVersion:1,accountLogin:m.accountLogin,period:m.period,asOf:m.asOf,timezone:m.timezone,attribution:m.attribution,goalIds:m.goalIds,currency:m.currency,vat:m.vat,source,rows:normalized};return {...dataset,datasetHash:sha(JSON.stringify(canonical(dataset)))};
}
export function importBrowserFile(file, manifest) {
  const bytes=readFileSync(file);assert(bytes.length<=100*1024*1024,'файл слишком большой');
  let rows;
  if(manifest.format==='xlsx'){
    assert(nonempty(manifest.sheet),'нужно точное имя вкладки XLSX');const sheet=readWorkbook(file).sheets.find(s=>s.name===manifest.sheet);assert(sheet,'вкладка не найдена');rows=sheet.rows;
  } else {
    assert(manifest.format==='csv'||manifest.format==='tsv','формат должен быть csv, tsv или xlsx');const decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes);const delimiter=manifest.format==='tsv'?'\t':manifest.delimiter;rows=parseDelimited(decoded,delimiter);
  }
  return importBrowserRows(rows,manifest,sha(bytes));
}

// The CLI consumes only a locally normalized, unchanged dataset. This detects accidental editing, not forgery.
export function verifyBrowserDataset(dataset) {
  const {datasetHash,...body}=dataset??{};assert(typeof datasetHash==='string'&&datasetHash===sha(JSON.stringify(canonical(body))),'datasetHash не совпадает; повторите импорт исходника');
  assert(/^[a-f0-9]{64}$/.test(body.source?.rawSha256??'')&&/^[a-f0-9]{64}$/.test(body.source?.manifestSha256??''),'нет хешей исходника и паспорта');
  return dataset;
}
