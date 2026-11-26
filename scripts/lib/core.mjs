import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import Ajv from 'ajv';

const SKILL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PROJECT_SCHEMA = JSON.parse(readFileSync(resolve(SKILL_DIR, 'contracts/project-v2.schema.json'), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: false });
ajv.addFormat('date', (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
const schemaValidate = ajv.compile(PROJECT_SCHEMA);

export const RELEASE_STATES = [
  'draft',
  'economics_ready',
  'measurement_ready',
  'semantics_ready',
  'campaign_ready',
  'build_verified',
  'uploaded_paused',
  'live_verified',
  'approved_to_start',
  'active',
];

export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Не удалось прочитать JSON ${file}: ${error.message}`);
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function hashObject(value) {
  const canonical = (item) => Array.isArray(item) ? item.map(canonical) : item && typeof item === 'object' ? Object.fromEntries(Object.keys(item).sort().filter((key) => item[key] !== undefined).map((key) => [key, canonical(item[key])])) : item;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export function normalizePhrase(value) {
  return String(value)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[!+\[\]()"']/g, ' ')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function words(value) {
  return normalizePhrase(value).split(' ').filter(Boolean);
}

export function negativeRelation(negative, keyword) {
  const negativeWords = words(negative);
  const keywordWords = new Set(words(keyword));
  if (!negativeWords.length) return 'none';
  return negativeWords.every((word) => keywordWords.has(word)) ? 'full_intersection_ignored' : 'none';
}

function containsSequence(a, b, size = 3) {
  const left = words(a);
  const right = words(b);
  if (left.length < size || right.length < size) return false;
  for (let index = 0; index <= left.length - size; index += 1) {
    const sequence = left.slice(index, index + size).join(' ');
    if (right.join(' ').includes(sequence)) return true;
  }
  return false;
}

export function withTracking(rawUrl, trackingParams = '') {
  const url = new URL(rawUrl);
  const source = trackingParams.replace(/^\?/, '');
  for (const [key, value] of new URLSearchParams(source)) {
    if (!url.searchParams.has(key)) url.searchParams.set(key, value);
  }
  if (!url.pathname) url.pathname = '/';
  return url.toString();
}

function ageInDays(dateText) {
  const checked = new Date(`${dateText}T00:00:00Z`);
  return Math.floor((Date.now() - checked.getTime()) / 86_400_000);
}

function evidenceValue(field, path, errors, warnings) {
  if (field.status === 'unknown' || field.value === null) {
    errors.push(`${path}: НЕ ЗАПОЛНЕНО — число обязательно до выпуска`);
    return null;
  }
  if (field.status === 'hypothesis' && !field.confirmBy) {
    errors.push(`${path}: гипотеза без «чем подтвердить»`);
  }
  if (field.status === 'hypothesis') warnings.push(`${path}: используется гипотеза`);
  if (field.status === 'known' && ageInDays(field.checkedAt) > 93) {
    warnings.push(`${path}: источник старше 93 дней, перепроверить перед запуском`);
  }
  return field.value;
}

export function calculateEconomics(project) {
  const errors = [];
  const warnings = [];
  const directions = project.economics.directions.map((direction) => {
    const averageRevenue = evidenceValue(direction.averageRevenue, `${direction.key}.averageRevenue`, errors, warnings);
    const grossMargin = evidenceValue(direction.grossMargin, `${direction.key}.grossMargin`, errors, warnings);
    const leadToSaleRate = evidenceValue(direction.leadToSaleRate, `${direction.key}.leadToSaleRate`, errors, warnings);
    const siteConversionRate = evidenceValue(direction.siteConversionRate, `${direction.key}.siteConversionRate`, errors, warnings);
    const maxAcquisitionShare = evidenceValue(direction.maxAcquisitionShare, `${direction.key}.maxAcquisitionShare`, errors, warnings);
    const monthlyBudget = evidenceValue(direction.monthlyBudget, `${direction.key}.monthlyBudget`, errors, warnings);
    const values = [averageRevenue, grossMargin, leadToSaleRate, siteConversionRate, maxAcquisitionShare, monthlyBudget];
    if (values.some((value) => value === null)) return { key: direction.key, name: direction.name, decision: 'blocked' };

    if (grossMargin > averageRevenue) errors.push(`${direction.key}: grossMargin не может быть больше averageRevenue`);
    for (const [name, value] of Object.entries({ leadToSaleRate, siteConversionRate, maxAcquisitionShare })) {
      if (value > 1) errors.push(`${direction.key}.${name}: доля должна быть от 0 до 1`);
    }

    const scenario = (factor) => {
      const saleRate = Math.min(1, leadToSaleRate * factor);
      const conversionRate = Math.min(1, siteConversionRate * factor);
      const maxCPA = grossMargin * maxAcquisitionShare * saleRate;
      const maxCPC = maxCPA * conversionRate;
      const expectedClicks = maxCPC > 0 ? monthlyBudget / maxCPC : 0;
      const expectedLeads = expectedClicks * conversionRate;
      const expectedSales = expectedLeads * saleRate;
      return roundObject({ maxCPA, maxCPC, expectedClicks, expectedLeads, expectedSales });
    };
    const scenarios = { conservative: scenario(0.8), base: scenario(1), optimistic: scenario(1.2) };
    const weeklyBudget = monthlyBudget * 12 / 52;
    const recommendedLearningBudget = scenarios.base.maxCPA * 10;
    const qualifiedRate = direction.qualifiedLeadToSaleRate ? evidenceValue(direction.qualifiedLeadToSaleRate, `${direction.key}.qualifiedLeadToSaleRate`, errors, warnings) : null;
    if (qualifiedRate !== null && (qualifiedRate <= 0 || qualifiedRate > 1 || qualifiedRate < leadToSaleRate)) errors.push(`${direction.key}: некорректная qualifiedLeadToSaleRate`);
    const maxCPAByStage = { lead: scenarios.base.maxCPA, sale: round(grossMargin * maxAcquisitionShare), qualified_lead: qualifiedRate === null ? null : round(grossMargin * maxAcquisitionShare * qualifiedRate) };
    const hasHypothesis = ['averageRevenue', 'grossMargin', 'leadToSaleRate', 'siteConversionRate', 'maxAcquisitionShare', 'monthlyBudget', ...(direction.qualifiedLeadToSaleRate ? ['qualifiedLeadToSaleRate'] : [])]
      .some((key) => direction[key].status === 'hypothesis');
    const decision = scenarios.base.maxCPA <= 0 || scenarios.base.maxCPC <= 0
      ? 'reject'
      : hasHypothesis || weeklyBudget < recommendedLearningBudget ? 'experiment' : 'go';
    return {
      key: direction.key,
      name: direction.name,
      decision,
      weeklyBudget: round(weeklyBudget),
      recommendedLearningBudget: round(recommendedLearningBudget),
      scenarios,
      maxCPAByStage,
      note: 'Консервативный и оптимистичный сценарии — чувствительность ±20% конверсий, не прогноз.',
    };
  });
  return { currency: project.economics.currency, taxBasis: project.economics.taxBasis, directions, errors, warnings };
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function roundObject(value) {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, round(item)]));
}

function checkUnique(items, selector, path, errors) {
  const seen = new Set();
  for (const item of items) {
    const value = selector(item);
    if (seen.has(value)) errors.push(`${path}: дубль «${value}»`);
    seen.add(value);
  }
}

function validateUrl(raw, project, path, errors) {
  let url;
  try {
    url = new URL(raw, project.landing.baseUrl);
  } catch {
    errors.push(`${path}: некорректный URL «${raw}»`);
    return;
  }
  if (!['http:', 'https:'].includes(url.protocol)) errors.push(`${path}: разрешены только http/https`);
  if (!project.landing.allowedHosts.includes(url.hostname)) errors.push(`${path}: хост ${url.hostname} отсутствует в landing.allowedHosts`);
  if (url.username || url.password) errors.push(`${path}: URL не должен содержать логин или пароль`);
}

// Signals request a reasoned review; counts below capacity are not platform errors.
export function creativeCompleteness(ad, placements) {
  const issues = [];
  const add = (code, message) => issues.push({ code, message });
  if (ad.titles.length < 7) add('titleCoverage', `${ad.titles.length}/7 заголовков: оценить недостающие смысловые роли`);
  if (ad.texts.length < 3) add('textCoverage', `${ad.texts.length}/3 текстов: оценить разнообразие предложений`);
  if (!ad.sitelinks.length) add('sitelinks', 'нет быстрых ссылок: проверить полезные маршруты');
  if (!ad.callouts.length) add('callouts', 'нет уточнений: проверить подтверждённые факты');
  if (!ad.displayUrlPath?.trim()) add('displayUrl', 'пустая отображаемая ссылка: оценить применимость');
  if (['network', 'both'].includes(placements) && !ad.imageHashes?.length) add('images', 'нет изображений для сетей: проверить формат и места показа');
  const generic = ad.sitelinks.filter((link) => normalizePhrase(link.description) === normalizePhrase(`Посмотреть ${link.title}`));
  const descriptions = ad.sitelinks.map((link) => normalizePhrase(link.description));
  if (generic.length || new Set(descriptions).size < descriptions.length) add('sitelinkDescriptions', 'шаблонные или повторяющиеся описания быстрых ссылок: проверить пользу');
  return issues;
}

export function validateProject(project, { requireEvidence = true } = {}) {
  const errors = [];
  const warnings = [];
  if (!schemaValidate(project)) {
    for (const issue of schemaValidate.errors ?? []) {
      errors.push(`schema${issue.instancePath || '/'}: ${issue.message}`);
    }
    return { ok: false, errors, warnings, gates: { state: 'draft' } };
  }

  const economics = calculateEconomics(project);
  errors.push(...economics.errors);
  warnings.push(...economics.warnings);
  if (!project.economics.directions.length) errors.push('economics.directions: нет ни одного направления');
  if (!project.measurement.counterIds.length) errors.push('measurement.counterIds: не указан счётчик Метрики');
  if (!project.measurement.goals.length) errors.push('measurement.goals: нет ни одной бизнес-цели');
  if (!project.semantics.masks.length) errors.push('semantics.masks: нет масок');
  if (!project.semantics.phrases.length) errors.push('semantics.phrases: ядро не собрано');
  if (!project.campaigns.length) errors.push('campaigns: кампания не спроектирована');
  const directionKeys = new Set(project.economics.directions.map((item) => item.key));
  const goalIds = new Set(project.measurement.goals.map((item) => item.id));
  const maskKeys = new Set(project.semantics.masks.map((item) => item.key));
  const groups = project.campaigns.flatMap((campaign) => campaign.groups);
  const groupKeys = new Set(groups.map((group) => group.key));
  checkUnique(project.economics.directions, (item) => item.key, 'economics.directions', errors);
  checkUnique(project.measurement.goals, (item) => item.id, 'measurement.goals', errors);
  checkUnique(project.semantics.masks, (item) => item.key, 'semantics.masks', errors);
  checkUnique(project.campaigns, (item) => item.key, 'campaigns', errors);
  checkUnique(groups, (item) => item.key, 'campaign groups', errors);

  for (const goal of project.measurement.goals) {
    if (!goal.verified) errors.push(`measurement.goals.${goal.id}: цель не проверена реальным действием`);
    if (ageInDays(goal.verifiedAt) > 93) warnings.push(`measurement.goals.${goal.id}: проверка старше 93 дней`);
  }

  const included = new Map();
  for (const phrase of project.semantics.phrases) {
    if (!maskKeys.has(phrase.maskKey)) errors.push(`semantics: фраза «${phrase.text}» ссылается на неизвестную маску ${phrase.maskKey}`);
    if (phrase.decision === 'review') errors.push(`semantics: фраза «${phrase.text}» требует решения`);
    if (phrase.decision === 'include') {
      if (!phrase.groupKey) errors.push(`semantics: включённая фраза «${phrase.text}» без groupKey`);
      else if (!groupKeys.has(phrase.groupKey)) errors.push(`semantics: фраза «${phrase.text}» ссылается на неизвестную группу ${phrase.groupKey}`);
      included.set(normalizePhrase(phrase.text), phrase);
    }
  }
  checkUnique(project.semantics.phrases, (item) => normalizePhrase(item.text), 'semantics.phrases', errors);
  for (const mask of project.semantics.masks) {
    if (!directionKeys.has(mask.directionKey)) errors.push(`semantics.masks.${mask.key}: неизвестное направление ${mask.directionKey}`);
    if (!project.semantics.phrases.some((item) => item.maskKey === mask.key)) errors.push(`semantics.masks.${mask.key}: нет результатов Wordstat`);
  }

  for (const campaign of project.campaigns) {
    const prefix = `campaigns.${campaign.key}`;
    if (campaign.blockedBy.length) errors.push(`${prefix}: блокеры — ${campaign.blockedBy.join('; ')}`);
    for (const key of campaign.directionKeys) if (!directionKeys.has(key)) errors.push(`${prefix}: неизвестное направление ${key}`);
    if (campaign.strategy.type === 'maximum_conversions' && !campaign.strategy.goalId) errors.push(`${prefix}: стратегии конверсий нужен goalId`);
    if (campaign.strategy.goalId && !goalIds.has(campaign.strategy.goalId)) errors.push(`${prefix}: неизвестный goalId ${campaign.strategy.goalId}`);
    const economicsRows = economics.directions.filter((item) => campaign.directionKeys.includes(item.key));
    if (economicsRows.some((item) => item.decision === 'reject' || item.decision === 'blocked')) errors.push(`${prefix}: содержит недопущенное экономикой направление`);
    const strictBudget = economicsRows.reduce((sum, item) => sum + (item.recommendedLearningBudget || 0), 0);
    if (campaign.strategy.type === 'maximum_conversions' && campaign.strategy.weeklyBudget < strictBudget) {
      warnings.push(`${prefix}: недельный бюджет ${campaign.strategy.weeklyBudget} ниже ориентира обучения ${round(strictBudget)}`);
    }
    for (const group of campaign.groups) {
      const groupPath = `${prefix}.groups.${group.key}`;
      if (['search', 'both'].includes(campaign.placements) && (!group.autotargeting.enabled || !group.autotargeting.categories.length)) {
        errors.push(`${groupPath}: для поиска нужна минимум одна категория автотаргетинга`);
      }
      for (const keyword of group.keywords) {
        const keywordWords = words(keyword);
        if (keywordWords.length > 7) errors.push(`${groupPath}: ключ «${keyword}» содержит больше 7 слов`);
        for (const word of keywordWords) if (word.length > 35) errors.push(`${groupPath}: слово «${word}» в ключе длиннее 35 знаков`);
        const semantic = included.get(normalizePhrase(keyword));
        if (!semantic) errors.push(`${groupPath}: ключ «${keyword}» не допущен семантикой`);
        else if (semantic.groupKey !== group.key) errors.push(`${groupPath}: ключ «${keyword}» назначен семантикой группе ${semantic.groupKey}`);
        for (const negative of [...campaign.negativeKeywords, ...group.negativeKeywords]) {
          if (negativeRelation(negative, keyword) === 'full_intersection_ignored') {
            warnings.push(`${groupPath}: минус «${negative}» полностью пересекается с ключом «${keyword}» по локальной лексической эвристике; проверьте операторы и поле ввода: серверное сопоставление Директа здесь не проверено`);
          }
        }
      }
      const negativeLength = [...campaign.negativeKeywords, ...group.negativeKeywords]
        .reduce((sum, item) => sum + item.replace(/[\s!+\-[\]()"]/g, '').length, 0);
      if (negativeLength > 4096) errors.push(`${groupPath}: суммарная длина минус-фраз больше 4096 знаков`);
      for (const negative of group.negativeKeywords) {
        const negativeWords = words(negative);
        if (negativeWords.length > 7) errors.push(`${groupPath}: минус-фраза «${negative}» содержит больше 7 слов`);
        for (const word of negativeWords) if (word.length > 35) errors.push(`${groupPath}: слово «${word}» в минус-фразе длиннее 35 знаков`);
      }
      checkUnique(group.keywords, normalizePhrase, `${groupPath}.keywords`, errors);
      for (const [adIndex, ad] of group.ads.entries()) {
        const adPath = `${groupPath}.ads.${adIndex}`;
        for (const field of ['titles', 'texts', 'callouts']) {
          checkUnique(ad[field], normalizePhrase, `${adPath}.${field}`, errors);
          if (ad[field].some((value) => !normalizePhrase(value))) errors.push(`${adPath}.${field}: пустой по смыслу элемент`);
        }
        for (const issue of creativeCompleteness(ad, campaign.placements)) {
          warnings.push(`${adPath}.${issue.code}: ${issue.message}`);
          if (requireEvidence && (ad.completenessNotes?.[issue.code]?.trim().length ?? 0) < 12) {
            errors.push(`${adPath}.completenessNotes.${issue.code}: дополнить объявление или записать содержательное обоснование решения`);
          }
        }
        validateUrl(ad.href, project, `${adPath}.href`, errors);
        ad.titles.forEach((title, index) => {
          if (title.length > 56) errors.push(`${adPath}.titles.${index}: ${title.length} знаков, лимит 56`);
          for (const word of words(title)) if (word.length > 22) errors.push(`${adPath}.titles.${index}: слово «${word}» длиннее 22 знаков`);
        });
        ad.texts.forEach((text, index) => {
          if (text.replace(/[!,.;:"]/g, '').length > 81) errors.push(`${adPath}.texts.${index}: текст длиннее 81 знака без узких символов`);
          for (const word of words(text)) if (word.length > 23) errors.push(`${adPath}.texts.${index}: слово «${word}» длиннее 23 знаков`);
        });
        for (const title of ad.titles) for (const text of ad.texts) {
          if (containsSequence(title, text)) errors.push(`${adPath}: повтор трёх слов в паре «${title}» / «${text}»`);
        }
        const sitelinkTitleLength = ad.sitelinks.reduce((sum, item) => sum + item.title.length, 0);
        if (sitelinkTitleLength > 66) errors.push(`${adPath}: сумма заголовков быстрых ссылок ${sitelinkTitleLength}, лимит 66`);
        for (const [index, link] of ad.sitelinks.entries()) {
          if (link.title.length > 30) errors.push(`${adPath}.sitelinks.${index}: заголовок длиннее 30`);
          if (link.description.length > 60) errors.push(`${adPath}.sitelinks.${index}: описание длиннее 60`);
          validateUrl(link.href, project, `${adPath}.sitelinks.${index}.href`, errors);
        }
        const calloutLength = ad.callouts.reduce((sum, item) => sum + item.length, 0);
        if (calloutLength > 76) errors.push(`${adPath}: сумма уточнений ${calloutLength}, мобильный лимит 76`);
        for (const callout of ad.callouts) if (callout.length > 25) errors.push(`${adPath}: уточнение «${callout}» длиннее 25`);
      }
    }
  }

  validateReleasePolicy(project, economics, errors);
  if (requireEvidence) validateChecks(project, errors);
  const gates = deriveGates(project, economics, errors);
  if (!requireEvidence) { gates.campaignReady = false; gates.state = errors.length ? gates.state : 'content_validated'; }
  return { ok: errors.length === 0, errors, warnings, gates, economics };
}

function deriveGates(project, economics, errors) {
  const economicsReady = !economics.errors.length && economics.directions.every((item) => !['blocked', 'reject'].includes(item.decision));
  const measurementReady = economicsReady && project.measurement.goals.some((item) => item.verified && ['lead', 'qualified_lead', 'sale'].includes(item.businessStage));
  const semanticsReady = measurementReady && project.semantics.phrases.every((item) => item.decision !== 'review') && project.semantics.masks.every((mask) => project.semantics.phrases.some((item) => item.maskKey === mask.key));
  const campaignReady = semanticsReady && errors.length === 0;
  const state = campaignReady ? 'campaign_ready' : semanticsReady ? 'semantics_ready' : measurementReady ? 'measurement_ready' : economicsReady ? 'economics_ready' : 'draft';
  return { economicsReady, measurementReady, semanticsReady, campaignReady, state };
}

export function buildManifest(project, backend, files = []) {
  return {
    schemaVersion: 2,
    projectKey: project.project.key,
    sourceHash: hashObject(project),
    backend,
    generatedAt: new Date().toISOString(),
    files,
    releaseState: 'built_unverified',
    requiresApproval: true,
  };
}

export function formatValidation(result) {
  const lines = [result.ok ? 'VALIDATION OK' : `VALIDATION FAILED (${result.errors.length})`, `state: ${result.gates.state}`];
  if (result.errors.length) lines.push('', 'Ошибки:', ...result.errors.map((item) => `  ✗ ${item}`));
  if (result.warnings.length) lines.push('', 'Предупреждения:', ...result.warnings.map((item) => `  ! ${item}`));
  return lines.join('\n');
}

export function resolveHref(project, href, trackingParams = '') {
  const absolute = new URL(href, project.landing.baseUrl).toString();
  return withTracking(absolute, trackingParams);
}

export function creativeReviewMarkdown(project) {
  const lines = [`# Creative review: ${project.project.name}`, '', `Версия проекта: ${reviewHash(project)}. Проверь каждую строку: смысл, правдивость, соответствие посадочной.`, ''];
  for (const campaign of project.campaigns) for (const group of campaign.groups) {
    lines.push(`## ${campaign.name} / ${group.name}`, '');
    group.ads.forEach((ad, adIndex) => {
      lines.push(`### Объявление ${adIndex + 1}`, '', '| # | Заголовок | Текст | Решение |', '|---:|---|---|---|');
      let pair = 0;
      for (const title of ad.titles) for (const text of ad.texts) {
        pair += 1;
        lines.push(`| ${pair} | ${title.replace(/\|/g, '\\|')} | ${text.replace(/\|/g, '\\|')} | [ ] approve / [ ] reject |`);
      }
      lines.push('', 'Полнота и применимость:',
        `- Формат адаптера: комбинаторное; места: ${campaign.placements}. Заголовки ${ad.titles.length}/7; тексты ${ad.texts.length}/3; быстрые ссылки ${ad.sitelinks.length}/8.`,
        `- Отображаемая ссылка: ${ad.displayUrlPath || '(пусто)'}. Уточнения: ${ad.callouts.join('; ') || '(нет)'}.`,
        `- Изображения: ${ad.imageHashes?.length ?? 0}; видео: ${ad.videoExtensionIds?.length ?? 0}. Оценить применимость; видео для поиска не обязательно.`,
        '- Проверить смысловое разнообразие, доказательства обещаний и полезность каждого маршрута.');
      for (const link of ad.sitelinks) lines.push(`- Быстрая ссылка: ${link.title} — ${link.description} → ${link.href}`);
      for (const issue of creativeCompleteness(ad, campaign.placements)) {
        lines.push(`- ${issue.code}: ${issue.message}. Решение: ${ad.completenessNotes?.[issue.code] || '[требуется обоснование или дополнение]'}`);
      }
      lines.push('');
    });
  }
  return `${lines.join('\n')}\n`;
}

export { SKILL_DIR };

// Evidence is bound to the complete project content, excluding the evidence itself.
export function reviewHash(project) {
  const { checks, ...content } = project;
  return hashObject(content);
}

function validateChecks(project, errors) {
  const sourceHash = reviewHash(project);
  for (const name of ['landingTechnical', 'landingBrowser', 'creative']) {
    const check = project.checks?.[name];
    if (!check || !check.passed || check.sourceHash !== sourceHash || !check.evidence?.trim()) {
      errors.push(`checks.${name}: нет подтверждения текущей версии ${sourceHash}`);
    } else if (ageInDays(check.checkedAt) < 0 || ageInDays(check.checkedAt) > 93) {
      errors.push(`checks.${name}: дата проверки будущая или старше 93 дней`);
    }
  }
}

function validateReleasePolicy(project, economics, errors) {
  const totals = new Map();
  for (const campaign of project.campaigns) {
    const prefix = `campaigns.${campaign.key}`;
    const allocation = campaign.budgetAllocation ?? (campaign.directionKeys.length === 1 ? { [campaign.directionKeys[0]]: campaign.strategy.weeklyBudget } : {});
    if (Object.keys(allocation).some((key) => !campaign.directionKeys.includes(key)) || campaign.directionKeys.some((key) => !(allocation[key] > 0)) || Math.abs(Object.values(allocation).reduce((a, b) => a + b, 0) - campaign.strategy.weeklyBudget) > 0.01) {
      errors.push(`${prefix}: budgetAllocation должен распределять весь недельный бюджет по directionKeys`);
    }
    for (const [key, amount] of Object.entries(allocation)) totals.set(key, (totals.get(key) ?? 0) + amount);
    const rows = economics.directions.filter((row) => campaign.directionKeys.includes(row.key));
    const goal = project.measurement.goals.find((item) => item.id === campaign.strategy.goalId);
    if (campaign.strategy.targetCPA && !goal) errors.push(`${prefix}: targetCPA требует businessStage проверенной цели`);
    if (goal) {
      const limits = rows.map((row) => row.maxCPAByStage?.[goal.businessStage]);
      if (limits.some((limit) => limit == null)) errors.push(`${prefix}: нет экономики для цели ${goal.businessStage}`);
      else if (campaign.strategy.targetCPA && campaign.strategy.targetCPA > Math.min(...limits)) errors.push(`${prefix}: targetCPA превышает экономический предел ${goal.businessStage}`);
    }
    const needsExperiment = rows.some((row) => row.decision === 'experiment') || (campaign.strategy.type === 'maximum_conversions' && campaign.strategy.weeklyBudget < rows.reduce((sum, row) => sum + (row.recommendedLearningBudget ?? 0), 0));
    if (needsExperiment && !campaign.experiment) errors.push(`${prefix}: experiment требует лимит, даты, владельца и критерии остановки/успеха`);
    const exp = campaign.experiment;
    if (exp) {
      const days = (Date.parse(exp.endDate) - Date.parse(exp.startDate)) / 86400000 + 1;
      if (days <= 0 || exp.reviewDate < exp.startDate || exp.reviewDate > exp.endDate || exp.startDate !== project.release.startDate) errors.push(`${prefix}: даты experiment не согласованы со стартом и проверкой`);
      if (exp.maxSpend > rows.reduce((sum, row) => sum + row.weeklyBudget * 52 / 12, 0)) errors.push(`${prefix}: experiment.maxSpend выше месячного бюджета направления`);
    }
    if (['manual', 'max_profit'].includes(campaign.strategy.type) || campaign.strategy.targetCrr !== undefined) errors.push(`${prefix}: стратегия/targetCrr пока не поддерживается адаптерами v2; требуется отдельная реализация и проверка`);
    if (campaign.placements === 'both') errors.push(`${prefix}: both пока не поддерживается: распределите бюджет между search/network явно`);
    for (const group of campaign.groups) {
      if (group.audienceIds?.length || group.intent === 'retargeting') errors.push(`${prefix}.${group.key}: аудитории/ретаргетинг пока не поддерживаются адаптерами v2`);
    }
  }
  for (const row of economics.directions) {
    if ((totals.get(row.key) ?? 0) > row.weeklyBudget + 0.01) errors.push(`${row.key}: суммарный недельный бюджет кампаний превышает месячный бюджет × 12/52`);
  }
}
