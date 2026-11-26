import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { normalizePhrase } from './core.mjs';

const WORDSTAT_URL = 'https://searchapi.api.cloud.yandex.net/v2/wordstat/topRequests';
const DEFAULT_SECRET = `${homedir()}/.config/yandex-direct/yandex-cloud`;

function readApiKey(path = process.env.YANDEX_CLOUD_ENV || DEFAULT_SECRET) {
  if (process.env.YC_API_KEY) return process.env.YC_API_KEY;
  if (!existsSync(path)) throw new Error(`Нет файла доступа Wordstat: ${path}`);
  const line = readFileSync(path, 'utf8').split(/\r?\n/).find((item) => /^\s*YC_API_KEY=/.test(item));
  if (!line) throw new Error(`${path}: нет YC_API_KEY`);
  const value = line.replace(/^\s*YC_API_KEY=/, '').trim().replace(/^['"]|['"]$/g, '');
  if (!value) throw new Error(`${path}: YC_API_KEY пуст`);
  return value;
}

function cacheName(mask, regions) {
  return `${createHash('sha256').update(`${mask}\0${regions.join(',')}`).digest('hex').slice(0, 16)}.json`;
}

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

export async function fetchWordstat(mask, options = {}) {
  if (!mask || mask.length > 400) throw new Error('Wordstat: маска должна содержать 1–400 знаков');
  const regions = options.regions ?? [];
  if (!regions.every((item) => Number.isInteger(item) && item >= 0)) throw new Error('Wordstat: region ID должен быть целым неотрицательным числом');
  const numPhrases = options.numPhrases ?? 2000;
  if (!Number.isInteger(numPhrases) || numPhrases < 1 || numPhrases > 2000) throw new Error('Wordstat: numPhrases должен быть 1–2000');
  const cacheDir = resolve(options.cacheDir ?? '.yd/wordstat');
  mkdirSync(cacheDir, { recursive: true });
  const cachePath = join(cacheDir, cacheName(mask, regions));
  if (existsSync(cachePath) && !options.refresh) {
    return { ...JSON.parse(readFileSync(cachePath, 'utf8')), _cache: true, _cachePath: cachePath };
  }
  if (options.offline) throw new Error(`Wordstat: нет кэша для «${mask}», offline-режим запрещает запрос`);

  const apiKey = readApiKey(options.secretPath);
  const body = { phrase: mask, numPhrases, regions: regions.map(String), devices: ['DEVICE_ALL'] };
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 90_000);
    try {
      const response = await fetch(WORDSTAT_URL, {
        method: 'POST',
        headers: { Authorization: `Api-key ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
      if (response.status === 429 && attempt < 3) {
        await sleep((attempt + 1) * 10_000);
        continue;
      }
      if (!response.ok) throw new Error(`Wordstat HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
      const responseBody = await response.json();
      const record = {
        request: { mask, regions, numPhrases },
        fetchedAt: new Date().toISOString(),
        totalCount: Number(responseBody.totalCount ?? 0),
        results: (responseBody.results ?? []).map((item) => ({ phrase: String(item.phrase), count: Number(item.count ?? 0) })),
        associations: (responseBody.associations ?? []).map((item) => ({ phrase: String(item.phrase), count: Number(item.count ?? 0) })),
      };
      writeFileSync(cachePath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      return { ...record, _cache: false, _cachePath: cachePath };
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep((attempt + 1) * 2_000);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw new Error(`Wordstat «${mask}»: ${lastError?.message ?? 'неизвестная ошибка'}`);
}

const JOB = /(?:^|[^\p{L}\p{N}])(ваканси\p{L}*|работа\p{L}*|резюме|зарплат\p{L}*|обучени[ея]|курс[ыа]?)(?=$|[^\p{L}\p{N}])/iu;
const DIY = /(?:^|[^\p{L}\p{N}])(своими руками|самому|самостоятельно|инструкция|скачать|реферат|курсовая)(?=$|[^\p{L}\p{N}])/iu;
const INFORMATIONAL = /^(как|что|почему|зачем|можно ли|форум|отзывы|фото)(?=$|[^\p{L}\p{N}])/iu;
const COMMERCIAL = /(?:^|[^\p{L}\p{N}])(купить|заказать|цена|стоимость|сколько стоит|записаться|услуга|рядом|недорого|срочно)(?=$|[^\p{L}\p{N}])/iu;

export function classifyPhrase(text, mask) {
  if (JOB.test(text)) return { intent: 'job', decision: 'exclude', reason: 'вакансия, работа или обучение' };
  if (DIY.test(text)) return { intent: 'diy', decision: 'exclude', reason: 'самостоятельное выполнение или учебный материал' };
  if (INFORMATIONAL.test(text)) return { intent: 'informational', decision: 'review', reason: 'информационный запрос требует проверки коммерческого намерения' };
  if (COMMERCIAL.test(text)) return { intent: 'commercial', decision: 'include', reason: 'явный коммерческий модификатор', groupKey: mask.groupKey };
  return { intent: 'unknown', decision: 'review', reason: 'намерение нельзя надёжно определить автоматически' };
}

function wordstatSourceDate(response) {
  // Keep the calendar date in the source's recorded timezone, including old caches.
  const value = response.fetchedAt;
  const parts = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  const instant = parts ? Date.parse(value) : NaN;
  const calendar = parts ? new Date(`${parts[1]}T00:00:00.000Z`) : null;
  const zone = parts?.[5];
  const valid = parts && Number.isFinite(instant) && instant <= Date.now()
    && Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 10) === parts[1]
    && Number(parts[2]) < 24 && Number(parts[3]) < 60 && Number(parts[4]) < 60
    && (zone === 'Z' || (Number(zone.slice(1, 3)) < 24 && Number(zone.slice(4, 6)) < 60));
  if (!valid) {
    throw new Error(`Wordstat: отсутствует или некорректен fetchedAt (${response._cachePath ?? 'источник без пути'}). Восстановите достоверный источник с ISO-датой и часовым поясом либо осознанно выполните semantics --refresh без --offline; автоматический запрос не выполняется`);
  }
  return parts[1];
}

export function mergeWordstat(project, responses) {
  const existing = new Map(project.semantics.phrases.map((item) => [normalizePhrase(item.text), item]));
  for (const { mask, response } of responses) {
    const checkedAt = wordstatSourceDate(response);
    for (const row of [...response.results, ...response.associations]) {
      const normalized = normalizePhrase(row.phrase);
      if (!normalized || existing.has(normalized)) continue;
      existing.set(normalized, {
        text: row.phrase.trim(),
        maskKey: mask.key,
        count: Number(row.count),
        source: `Wordstat API: ${response._cachePath}`,
        checkedAt,
        ...classifyPhrase(row.phrase, mask),
      });
    }
  }
  return {
    ...project,
    semantics: {
      ...project.semantics,
      phrases: [...existing.values()].sort((a, b) => b.count - a.count || a.text.localeCompare(b.text, 'ru')),
    },
  };
}

export function semanticSummary(project) {
  const totals = {};
  for (const phrase of project.semantics.phrases) {
    const key = `${phrase.decision}:${phrase.intent}`;
    totals[key] = (totals[key] ?? 0) + 1;
  }
  const masks = project.semantics.masks.map((mask) => ({
    key: mask.key,
    phraseCount: project.semantics.phrases.filter((item) => item.maskKey === mask.key).length,
    included: project.semantics.phrases.filter((item) => item.maskKey === mask.key && item.decision === 'include').length,
    review: project.semantics.phrases.filter((item) => item.maskKey === mask.key && item.decision === 'review').length,
  }));
  const included = project.semantics.phrases.filter((item) => item.decision === 'include');
  const crossGroupOverlaps = [];
  for (let leftIndex = 0; leftIndex < included.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < included.length; rightIndex += 1) {
      const left = included[leftIndex];
      const right = included[rightIndex];
      if (!left.groupKey || !right.groupKey || left.groupKey === right.groupKey) continue;
      const leftWords = new Set(normalizePhrase(left.text).split(' '));
      const rightWords = new Set(normalizePhrase(right.text).split(' '));
      const leftSubset = [...leftWords].every((word) => rightWords.has(word));
      const rightSubset = [...rightWords].every((word) => leftWords.has(word));
      if (!leftSubset && !rightSubset) continue;
      const broad = leftSubset ? left : right;
      const narrow = leftSubset ? right : left;
      const broadWords = leftSubset ? leftWords : rightWords;
      const differentiators = normalizePhrase(narrow.text).split(' ').filter((word) => !broadWords.has(word));
      crossGroupOverlaps.push({
        broadPhrase: broad.text,
        broadGroupKey: broad.groupKey,
        narrowPhrase: narrow.text,
        narrowGroupKey: narrow.groupKey,
        suggestedNegative: differentiators.join(' '),
        action: 'review_cross_negative',
      });
    }
  }
  return {
    totals,
    masks,
    review: project.semantics.phrases.filter((item) => item.decision === 'review'),
    crossGroupOverlaps,
  };
}
