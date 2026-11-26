import { hashObject } from './core.mjs';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.trim() && v !== 'НЕ ЗАПОЛНЕНО';
const positiveId = (v) => Number.isSafeInteger(v) && v > 0;
const same = (a, b) => hashObject(a) === hashObject(b);
function need(condition, message) { if (!condition) throw new Error(message); }
function time(value, name) {
  need(typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)), `${name}: нужна дата-время с часовым поясом`);
  return Date.parse(value);
}
function snapshot(value) {
  need(object(value) && text(value.accountLogin) && text(value.evidence), 'Снимок: нужны accountLogin и evidence');
  time(value.capturedAt, 'capturedAt');
  need(Array.isArray(value.counterIds) && value.counterIds.length > 0 && value.counterIds.every(positiveId) && new Set(value.counterIds).size === value.counterIds.length, 'Снимок: нужны уникальные counterIds');
  need(object(value.entities) && Object.keys(value.entities).length > 0, 'Снимок: нет entities');
  for (const [key, entity] of Object.entries(value.entities)) {
    need(object(entity) && ['campaign', 'group', 'ad', 'keyword'].includes(entity.type) && positiveId(entity.id) && positiveId(entity.campaignId) && key === `${entity.type}:${entity.id}`, `Снимок: неверный объект ${key}`);
    need(object(entity.fields) && Object.keys(entity.fields).length > 0, `${key}: нет fields`);
    if (entity.type === 'campaign') need(entity.id === entity.campaignId, `${key}: неверный campaignId`);
    else need(value.entities[`campaign:${entity.campaignId}`]?.type === 'campaign', `${key}: нужен снимок родительской кампании`);
  }
  for (const [key, entity] of Object.entries(value.entities)) if (entity.type === 'campaign') {
    for (const field of ['budget', 'strategy', 'goals', 'schedule', 'status', 'regions', 'placements', 'autoRecommendations']) {
      need(Object.hasOwn(entity.fields, field) && entity.fields[field] != null, `${key}: не прочитано контрольное поле ${field}`);
    }
  }
}

export function buildChangePlan(before, request, { now = new Date().toISOString() } = {}) {
  snapshot(before);
  const age = time(now, 'now') - time(before.capturedAt, 'capturedAt');
  need(age >= 0 && age <= 86400000, 'Снимок: нужен свежий срез не старше 24 часов (локальная политика)');
  need(object(request) && request.accountLogin === before.accountLogin && text(request.reason) && text(request.owner), 'Изменение: проверьте аккаунт, reason и owner');
  need(Array.isArray(request.changes) && request.changes.length > 0, 'Изменение: нет changes');
  const seen = new Set();
  const changes = request.changes.map((change) => {
    need(object(change) && text(change.entityKey) && text(change.field) && Object.hasOwn(change, 'value') && change.value != null, 'Изменение: нужны entityKey, field, value');
    const entity = before.entities[change.entityKey];
    need(entity && Object.hasOwn(entity.fields, change.field), 'Изменение: поле не прочитано в исходном снимке');
    const key = JSON.stringify([change.entityKey, change.field]);
    need(!seen.has(key), 'Изменение: повтор поля'); seen.add(key);
    need(!same(entity.fields[change.field], change.value), 'Изменение: новое значение совпадает со старым');
    return { entityKey: change.entityKey, field: change.field, before: entity.fields[change.field], after: change.value };
  });
  const plan = { kind: 'existing-campaign-change', version: 1, accountLogin: before.accountLogin, counterIds: before.counterIds,
    beforeHash: hashObject(before), createdAt: now, owner: request.owner, reason: request.reason, changes,
    execution: 'manual_browser_or_reviewed_adapter', authorization: 'required_from_user_context' };
  return { ...plan, planHash: hashObject(plan) };
}

export function verifyChange(before, plan, after) {
  snapshot(before); snapshot(after);
  need(object(plan), 'Проверка: нет плана');
  const { planHash, ...content } = plan;
  need(planHash === hashObject(content), 'Проверка: hash плана не совпадает');
  need(plan.beforeHash === hashObject(before), 'Проверка: исходный снимок изменён');
  const rebuilt = buildChangePlan(before, { accountLogin: plan.accountLogin, owner: plan.owner, reason: plan.reason,
    changes: plan.changes.map((c) => ({ entityKey: c.entityKey, field: c.field, value: c.after })) }, { now: plan.createdAt });
  need(rebuilt.planHash === planHash, 'Проверка: контракт плана изменён');
  need(after.accountLogin === before.accountLogin && same([...after.counterIds].sort(), [...before.counterIds].sort()), 'Проверка: другой аккаунт или счётчик');
  need(time(after.capturedAt, 'after.capturedAt') >= time(plan.createdAt, 'createdAt'), 'Проверка: снимок after старше плана');
  const expected = structuredClone(before.entities);
  for (const change of plan.changes) expected[change.entityKey].fields[change.field] = change.after;
  const errors = [];
  for (const key of new Set([...Object.keys(expected), ...Object.keys(after.entities)])) {
    if (!Object.hasOwn(expected, key) || !Object.hasOwn(after.entities, key)) { errors.push(`${key}: изменён набор объектов`); continue; }
    const actual = after.entities[key];
    for (const field of ['type', 'id', 'campaignId']) if (expected[key][field] !== actual[field]) errors.push(`${key}: изменено ${field}`);
    for (const field of new Set([...Object.keys(expected[key].fields), ...Object.keys(actual.fields)])) {
      if (!Object.hasOwn(expected[key].fields, field) || !Object.hasOwn(actual.fields, field) || !same(expected[key].fields[field], actual.fields[field])) errors.push(`${key}.${field}: значение отличается от плана`);
    }
  }
  return { ok: errors.length === 0, status: errors.length ? 'readback_mismatch' : 'snapshot_matches_plan', planHash,
    beforeHash: plan.beforeHash, afterHash: hashObject(after), errors,
    scope: 'Только поля переданных снимков; не подтверждает разрешение, полноту выгрузки или показы.' };
}

export function verifyOfflineEvidence(input) {
  need(object(input) && object(input.batch), 'Офлайн: нужен batch');
  const { batch, receipt, matching } = input;
  need(positiveId(batch.counterId) && text(batch.batchId) && text(batch.evidence), 'Офлайн: нужны counterId, batchId, evidence');
  const prepared = time(batch.preparedAt, 'batch.preparedAt');
  need(Array.isArray(batch.events) && batch.events.length > 0, 'Офлайн: нет событий');
  const ids = new Set(); const dedupe = new Set();
  for (const event of batch.events) {
    need(object(event) && text(event.id) && !ids.has(event.id), 'Офлайн: отсутствует или повторяется event.id'); ids.add(event.id);
    need(text(event.target) && ['qualified_lead', 'appointment', 'visit', 'sale'].includes(event.stage) && text(event.evidence), 'Офлайн: нужны target, stage и evidence фактического события');
    need(object(event.identifier) && ['ClientId', 'UserId', 'Yclid', 'PurchaseId'].includes(event.identifier.type) && text(event.identifier.value), 'Офлайн: нужен исходный идентификатор строкой');
    need(Number.isSafeInteger(event.dateTime) && event.dateTime > 0 && event.dateTime * 1000 <= prepared, 'Офлайн: dateTime должен быть Unix seconds фактического события до подготовки');
    const key = hashObject([event.identifier, event.target, event.dateTime]);
    need(!dedupe.has(key), 'Офлайн: дубликат идентификатор/цель/время'); dedupe.add(key);
    if (event.price !== undefined) need(Number.isFinite(event.price) && event.price >= 0 && /^[A-Z]{3}$/.test(event.currency ?? ''), 'Офлайн: некорректные price/currency');
  }
  const batchHash = hashObject(batch);
  const result = { status: 'prepared', batchHash, counterId: batch.counterId, events: ids.size, matched: 0, unmatched: 0, pending: ids.size,
    scope: 'Проверена согласованность локальных свидетельств; содержимое источников подтверждает оператор.' };
  if (!receipt) { need(!matching, 'Офлайн: matching без receipt'); return result; }
  need(receipt.counterId === batch.counterId && receipt.batchHash === batchHash && text(receipt.uploadId) && text(receipt.evidence), 'Офлайн: квитанция другого пакета/счётчика или без evidence');
  const uploaded = time(receipt.uploadedAt, 'receipt.uploadedAt');
  need(uploaded >= prepared, 'Офлайн: загрузка раньше подготовки');
  need(['pending', 'processed', 'failed'].includes(receipt.processingStatus), 'Офлайн: неизвестный processingStatus');
  result.status = receipt.processingStatus === 'failed' ? 'failed' : receipt.processingStatus === 'pending' ? 'uploaded_pending' : 'processed_unverified';
  if (receipt.processingStatus === 'failed') need(text(receipt.reason), 'Офлайн: нужна причина ошибки');
  if (!matching) return result;
  need(receipt.processingStatus === 'processed', 'Офлайн: matching допустим только после обработки');
  need(matching.counterId === batch.counterId && matching.batchHash === batchHash && text(matching.evidence), 'Офлайн: отчёт привязки другого пакета/счётчика или без evidence');
  need(time(matching.checkedAt, 'matching.checkedAt') >= uploaded, 'Офлайн: проверка раньше загрузки');
  need(Array.isArray(matching.rows) && matching.rows.length === ids.size, 'Офлайн: нужен статус каждого события');
  const seen = new Set(); result.pending = 0;
  for (const row of matching.rows) {
    need(ids.has(row.eventId) && !seen.has(row.eventId), 'Офлайн: неизвестное или повторное событие в отчёте'); seen.add(row.eventId);
    need(['matched', 'unmatched', 'pending'].includes(row.status), 'Офлайн: неизвестный статус привязки');
    if (row.status !== 'matched') need(text(row.reason), 'Офлайн: нужна причина отсутствия привязки');
    result[row.status] += 1;
  }
  result.status = result.matched === ids.size ? 'matched' : result.matched > 0 ? 'partially_matched' : result.unmatched > 0 ? 'unmatched' : 'matching_pending';
  return result;
}
