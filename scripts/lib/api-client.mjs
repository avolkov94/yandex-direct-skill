import { homedir } from 'node:os';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { hashObject, writeJsonAtomic } from './core.mjs';
import { API_COLLECTIONS, validateApiPlan } from './api-plan.mjs';

const DEFAULT_SECRET = `${homedir()}/.config/yandex-direct/yandex-direct.json`;

function loadCredentials(path = process.env.YD_SECRETS || DEFAULT_SECRET) {
  if (!existsSync(path)) throw new Error(`Нет файла доступа Директа: ${path}`);
  const stat = statSync(path);
  if ((stat.mode & 0o777) !== 0o600) throw new Error(`${path}: права должны быть 600`);
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (!value.token) throw new Error(`${path}: нет token`);
  return value;
}

function replaceRefs(value, refs) {
  if (typeof value === 'string' && value.startsWith('$')) {
    if (!(value in refs)) throw new Error(`API-план: ещё не получен ID для ${value}`);
    return refs[value];
  }
  if (Array.isArray(value)) return value.map((item) => replaceRefs(item, refs));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceRefs(item, refs)]));
  return value;
}

function extractIds(response, count) {
  const rows = response?.result?.AddResults;
  if (!Array.isArray(rows) || rows.length !== count) throw new Error('API вернул неожиданный AddResults');
  return rows.map((row) => {
    if (row.Errors?.length) throw new Error(`API отказ: ${row.Errors.map((item) => `${item.Code} ${item.Message}`).join('; ')}`);
    if (!row.Id) throw new Error('API не вернул Id созданного объекта');
    return Number(row.Id);
  });
}

async function request(service, method, params, options) {
  const endpoint = options.environment === 'production'
    ? `https://api.direct.yandex.com/json/v501/${service}`
    : `https://api-sandbox.direct.yandex.com/json/v501/${service}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90_000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.token}`,
        'Client-Login': options.clientLogin,
        Accept: 'application/json',
        'Accept-Language': 'ru',
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ method, params }),
      signal: controller.signal,
      redirect: 'error',
    });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { throw new Error(`API HTTP ${response.status}: не-JSON ответ`); }
    if (!response.ok || body.error) throw new Error(`API ${service}.${method}: ${body.error?.error_detail ?? body.error?.error_string ?? response.status}`);
    return body;
  } finally {
    clearTimeout(timeout);
  }
}

const READBACK = {
  campaigns: { responseKey: 'Campaigns', fields: ['Id', 'Name', 'StartDate', 'TimeZone', 'NegativeKeywords'], extra: {
    UnifiedCampaignFieldNames: ['BiddingStrategy', 'Settings', 'CounterIds', 'AttributionModel', 'TrackingParams'],
    UnifiedCampaignSearchStrategyPlacementTypesFieldNames: ['SearchResults', 'ProductGallery', 'DynamicPlaces', 'Maps', 'SearchOrganizationList'],
  } },
  adgroups: { responseKey: 'AdGroups', fields: ['Id', 'Name', 'CampaignId', 'RegionIds', 'NegativeKeywords'], extra: { UnifiedAdGroupFieldNames: ['OfferRetargeting'] } },
  keywords: { responseKey: 'Keywords', fields: ['Id', 'Keyword', 'AdGroupId', 'AutotargetingSearchBidIsAuto'], extra: {
    AutotargetingSettingsCategoriesFieldNames: ['Exact', 'Narrow', 'Alternative', 'Accessory', 'Broader'],
    AutotargetingSettingsBrandOptionsFieldNames: ['WithoutBrands', 'WithAdvertiserBrand', 'WithCompetitorsBrand'],
  } },
  ads: { responseKey: 'Ads', fields: ['Id', 'AdGroupId', 'Type'], extra: { ResponsiveAdFieldNames: ['Titles', 'Texts', 'Href', 'DisplayUrlPath', 'SitelinkSetId', 'AdExtensions', 'AdImages', 'VideoExtensions', 'BusinessId'] } },
  sitelinks: { responseKey: 'SitelinksSets', fields: ['Id', 'Sitelinks'] },
  adextensions: { responseKey: 'AdExtensions', fields: ['Id'], extra: { CalloutFieldNames: ['CalloutText'] } },
};

// Compare every explicitly sent field, tolerating server-added metadata/defaults.
function assertSubset(expected, actual, path) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) throw new Error(`Read-back: ${path} отсутствует`);
    if (path.endsWith('.Settings')) {
      for (const item of expected) assertSubset(item, actual.find((row) => row.Option === item.Option), path);
    } else {
      if (expected.length !== actual.length) throw new Error(`Read-back: ${path} отличается от плана`);
      const unordered = /\.(Items|RegionIds|AdExtensionIds|AdImageHashes|VideoExtensionIds)$/.test(path) && expected.every((v) => typeof v !== 'object');
      const left = unordered ? [...expected].sort() : expected;
      const right = unordered ? [...actual].sort() : actual;
      left.forEach((item, index) => assertSubset(item, right[index], `${path}[${index}]`));
    }
  } else if (expected && typeof expected === 'object') {
    for (const [key, value] of Object.entries(expected)) assertSubset(value, actual?.[key], `${path}.${key}`);
  } else if (expected !== actual) throw new Error(`Read-back: ${path} отличается от плана`);
}

function normalizeActual(service, item) {
  if (service !== 'ads') return item;
  const ad = item.ResponsiveAd ?? {};
  return { ...item, ResponsiveAd: { ...ad,
    Titles: (ad.Titles ?? []).map((v) => v.Title ?? v),
    Texts: (ad.Texts ?? []).map((v) => v.Text ?? v),
    AdExtensionIds: (ad.AdExtensions ?? []).map((v) => v.AdExtensionId),
    AdImageHashes: (ad.AdImages?.Items ?? []).map((v) => v.ImageHash),
    VideoExtensionIds: (ad.VideoExtensions?.Items ?? []).map((v) => v.CreativeId),
  } };
}

async function readBack(plan, state, requestImpl, requestOptions) {
  const verified = {};
  for (const [service, spec] of Object.entries(READBACK)) {
    const operations = plan.operations.filter((item) => item.service === service);
    if (!operations.length) continue;
    const items = [];
    for (let start = 0; start < operations.length; start += 100) {
      const ids = operations.slice(start, start + 100).map((item) => state.refs[item.produces[0]]);
      if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new Error(`Read-back ${service}: в checkpoint отсутствует ID`);
      let offset = 0;
      do {
        const response = await requestImpl(service, 'get', { SelectionCriteria: { Ids: ids }, FieldNames: spec.fields, ...spec.extra, Page: { Limit: 100, Offset: offset } }, requestOptions);
        const rows = response?.result?.[spec.responseKey];
        if (!Array.isArray(rows)) throw new Error(`Read-back ${service}: неожиданный ответ API`);
        items.push(...rows);
        const next = response.result.LimitedBy;
        if (next == null) break;
        if (!Number.isSafeInteger(next) || next <= offset) throw new Error(`Read-back ${service}: некорректная пагинация`);
        offset = next;
      } while (true);
    }
    const byId = new Map(items.map((item) => [Number(item.Id), item]));
    if (byId.size !== items.length) throw new Error(`Read-back ${service}: повторяющиеся ID`);
    for (const op of operations) {
      const id = state.refs[op.produces[0]];
      const actual = byId.get(id);
      if (!actual) throw new Error(`Read-back ${service}: объект ${id} не найден`);
      const expected = replaceRefs(op.params, state.refs)[API_COLLECTIONS[service]][0];
      assertSubset(expected, normalizeActual(service, actual), `${service}.${id}`);
    }
    verified[service] = { count: items.length, responseHash: hashObject(items) };
  }
  return verified;
}

export async function applyApiPlan(plan, options = {}) {
  validateApiPlan(plan);
  const environment = options.environment ?? 'sandbox';
  if (!['sandbox', 'production'].includes(environment)) throw new Error('environment должен быть sandbox или production');
  if (environment === 'production') {
    if (!options.apply) throw new Error('Production: требуется --apply');
    if (options.account !== plan.targetAccountLogin) throw new Error('Production: --account не совпадает с targetAccountLogin плана');
    if (options.confirmPlan !== plan.planHash) throw new Error('Production: --confirm-plan не совпадает с planHash');
    if (!options.approveWrite) throw new Error('Production: требуется --approve-write');
  }
  if (options.dryRun) return { dryRun: true, environment, operationCount: plan.operations.length, planHash: plan.planHash };

  const credentials = options.requestImpl ? { token: 'test-token', client_login: options.account || plan.targetAccountLogin } : loadCredentials(options.secretPath);
  const clientLogin = environment === 'production'
    ? options.account
    : options.account || credentials.client_login || plan.targetAccountLogin;
  if (!clientLogin) throw new Error('Не задан Client-Login');
  const statePath = resolve(options.statePath ?? joinStatePath(options.planPath, environment));
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {
    schemaVersion: 2,
    planHash: plan.planHash,
    environment,
    clientLogin,
    refs: {},
    completed: {},
  };
  if (state.planHash !== plan.planHash) throw new Error(`${statePath}: checkpoint относится к другому planHash`);

  if (state.environment !== environment || state.clientLogin !== clientLogin) throw new Error('checkpoint: другой аккаунт или среда');
  if (state.pending) throw new Error(`checkpoint: неопределённый результат ${state.pending.key}; сначала сверка с сервером, повтор add запрещён`);
  const requestImpl = options.requestImpl ?? request;
  const requestOptions = { environment, token: credentials.token, clientLogin };
  for (const operation of plan.operations) {
    if (state.completed[operation.key]) continue;
    const params = replaceRefs(operation.params, state.refs);
    state.pending = { key: operation.key, paramsHash: hashObject(params), startedAt: new Date().toISOString() };
    delete state.verifiedAt;
    delete state.readBack;
    writeJsonAtomic(statePath, state);
    const response = await requestImpl(operation.service, operation.method, params, requestOptions);
    const ids = extractIds(response, operation.produces.length);
    operation.produces.forEach((ref, index) => { state.refs[ref] = ids[index]; });
    state.completed[operation.key] = { completedAt: new Date().toISOString(), responseHash: hashObject(response) };
    delete state.pending;
    writeJsonAtomic(statePath, state);
  }
  delete state.verifiedAt;
  delete state.readBack;
  writeJsonAtomic(statePath, state);
  state.readBack = await readBack(plan, state, requestImpl, requestOptions);
  state.verifiedAt = new Date().toISOString();
  writeJsonAtomic(statePath, state);
  return { ...state, statePath };
}

function joinStatePath(planPath, environment) {
  if (!planPath) return `.yd/api-${environment}-state.json`;
  return resolve(dirname(resolve(planPath)), `.api-${environment}-state.json`);
}
