#!/usr/bin/env node
// Счётчик знаков по правилам Яндекс Директа.
// Лимиты и формулировки — skill/references/limits.md (сверено 2026-08-10).
// Вход: JSON структуры кампании (тот же файл, что читает build-campaign.js).
// Выход: отчёт по группам; код возврата 1, если есть хотя бы одна ошибка.

import { readFileSync } from 'node:fs';

// ── Лимиты ────────────────────────────────────────────────────────────────────
// Заголовки 1–7: «До 56 символов, включая пробелы и знаки препинания.
// В одном слове не может быть больше 22 символов.»
// Текст 1–3: «До 81 символа, включая пробелы, и до 15 знаков препинания.
// В одном слове не может быть больше 23 символов.»
export const L = {
  titleLen: 56,
  titleWord: 22,
  titlesMax: 7,
  textLen: 81,          // без знаков препинания
  textPunct: 15,        // знаки препинания отдельным лимитом
  textWord: 23,
  textsMax: 3,
  displayUrlLen: 20,
  urlLen: 1024,
  calloutLen: 25,
  calloutsSum: 76,      // мобильный лимит; на десктопе 132, считаем по строгому
  sitelinkTitleLen: 30,
  sitelinkTitlesSum: 66,
  sitelinkDescLen: 60,
  sitelinksMin: 4,
  sitelinksMax: 8,
  keywordLen: 4096,
  keywordWord: 35,
  keywordWords: 7,      // «не более 7 слов» без стоп-слов и минус-слов
  keywordsPerGroup: 200,  // «Количество фраз на группу — не более 200»
  negCampaignLen: 20000,  // «не более 20 000 символов без учета пробелов»
  negGroupLen: 4096,      // «не более 4096 символов без учета пробелов»
  negWords: 7,            // «Количество слов для одной минус-фразы — не более 7»
};

// Знаки препинания, которые в тексте считаются отдельным лимитом.
// В справке точный перечень не приведён — берём общепринятый набор
// и считаем строго: чем больше символов сюда попадёт, тем раньше сработает
// лимит 15, то есть ошибаемся в сторону безопасности.
const PUNCT = /[.,!?;:()"'«»„“”\-–—…/\\|&%№#*+=<>[\]{}~^`@$]/gu;

const countPunct = (s) => (s.match(PUNCT) || []).length;

// «Слово» — токен между пробелами. В справке правило разбиения не описано,
// поэтому дефис слово не разрывает: так строже, чем если разрывать.
const words = (s) => s.split(/\s+/).filter(Boolean);
const longestWord = (s) => words(s).reduce((m, w) => Math.max(m, [...w].length), 0);
const len = (s) => [...s].length;   // по кодовым точкам, а не по байтам

// Списки минус-фраз справка считает «без учета пробелов»
// (moderation/technical-restrictions, снято 2026-08-16). Запятые-разделители
// из счёта не выкидываем: они часть списка, и так строже, а не слабее.
const lenNoSpace = (s) => len(s.replace(/\s/g, ''));

// Проверка списка минус-фраз: суммарная длина без пробелов и «не более 7 слов»
// в каждой фразе. Слова считаем как у ключевых фраз — все токены, включая
// операторы: перечня стоп-слов справка не приводит, а строгий счёт не даст отказ.
function checkNegList(r, where, list, limit) {
  const joined = (list ?? []).join(',');
  if (!joined) return;
  const n = lenNoSpace(joined);
  if (n > limit) r.err(where, `${n} знаков без пробелов, лимит ${limit} — лишних ${n - limit}`);
  (list ?? []).forEach((k) => {
    const nw = words(k).length;
    if (nw > L.negWords) r.err(where, `${nw} слов в минус-фразе, лимит ${L.negWords}: «${k}»`);
  });
}

// ── Проверки ──────────────────────────────────────────────────────────────────
class Report {
  constructor() { this.errors = []; this.warnings = []; }
  err(where, msg) { this.errors.push(`${where}: ${msg}`); }
  warn(where, msg) { this.warnings.push(`${where}: ${msg}`); }
  get ok() { return this.errors.length === 0; }
}

function checkTitle(r, where, s, i) {
  const w = `${where} / заголовок ${i + 1}`;
  const n = len(s);
  if (n === 0) return r.err(w, 'пустой');
  if (n > L.titleLen) r.err(w, `${n} знаков, лимит ${L.titleLen} — лишних ${n - L.titleLen}: «${s}»`);
  const lw = longestWord(s);
  if (lw > L.titleWord) {
    const bad = words(s).filter((x) => len(x) > L.titleWord);
    r.err(w, `слово ${lw} знаков, лимит ${L.titleWord}: ${bad.map((x) => `«${x}»`).join(', ')}`);
  }
}

function checkText(r, where, s, i) {
  const w = `${where} / текст ${i + 1}`;
  const n = len(s);
  if (n === 0) return r.err(w, 'пустой');
  const p = countPunct(s);
  const body = n - p;
  if (body > L.textLen) r.err(w, `${body} знаков без препинания, лимит ${L.textLen} — лишних ${body - L.textLen}: «${s}»`);
  if (p > L.textPunct) r.err(w, `${p} знаков препинания, лимит ${L.textPunct}`);
  const lw = longestWord(s);
  if (lw > L.textWord) {
    const bad = words(s).filter((x) => len(x) > L.textWord);
    r.err(w, `слово ${lw} знаков, лимит ${L.textWord}: ${bad.map((x) => `«${x}»`).join(', ')}`);
  }
}

function checkAd(r, where, ad) {
  const titles = ad.titles ?? [];
  const texts = ad.texts ?? [];

  if (titles.length === 0) r.err(where, 'нет ни одного заголовка, «Заголовок 1» обязателен');
  if (titles.length > L.titlesMax) r.err(where, `${titles.length} заголовков, лимит ${L.titlesMax}`);
  if (titles.length > 0 && titles.length < 5) r.warn(where, `${titles.length} заголовков — комбинаторное объявление раскрывается с 5 и больше (YD38)`);
  titles.forEach((s, i) => checkTitle(r, where, s, i));

  if (texts.length === 0) r.err(where, 'нет ни одного текста, «Текст 1» обязателен');
  if (texts.length > L.textsMax) r.err(where, `${texts.length} текстов, лимит ${L.textsMax}`);
  if (texts.length === 1) r.warn(where, 'один текст — алгоритму нечего комбинировать');
  texts.forEach((s, i) => checkText(r, where, s, i));

  if (ad.displayUrl != null) {
    const d = ad.displayUrl;
    if (len(d) > L.displayUrlLen) r.err(`${where} / отображаемая ссылка`, `${len(d)} знаков, лимит ${L.displayUrlLen}: «${d}»`);
    const badChars = [...d].filter((c) => !/[\p{L}\p{N}\-№/%#.]/u.test(c));
    if (badChars.length) r.err(`${where} / отображаемая ссылка`, `недопустимые символы: ${[...new Set(badChars)].join(' ')}`);
  }

  const callouts = ad.callouts ?? [];
  callouts.forEach((s) => {
    if (len(s) > L.calloutLen) r.err(`${where} / уточнение`, `${len(s)} знаков, лимит ${L.calloutLen}: «${s}»`);
  });
  if (callouts.length) {
    const sum = callouts.reduce((a, s) => a + len(s), 0);
    if (sum > L.calloutsSum) r.err(`${where} / уточнения`, `сумма ${sum} знаков, мобильный лимит ${L.calloutsSum} — на телефоне покажутся не все`);
  }

  // Повторы между заголовком и текстом. Алгоритм соберёт любую пару, а модерация
  // не пропускает «многократные повторы одних и тех же слов или фраз»
  // (references/compliance.md). Ищем общую цепочку от 3 слов подряд.
  const norm = (s) => s.toLowerCase().replace(PUNCT, ' ').replace(/\s+/g, ' ').trim();
  const shingles = (s, n) => {
    const w = norm(s).split(' ');
    return new Set(w.length < n ? [] : w.slice(0, w.length - n + 1).map((_, i) => w.slice(i, i + n).join(' ')));
  };
  // Цепочка без единого буквенного слова — это число, а не повтор слов:
  // «95 000 ₽» в заголовке и в тексте это цена, а запрет модерации написан
  // про «многократные повторы одних и тех же слов или фраз» (ad-rules).
  // Правило добавлено 2026-08-26: цена намеренно стоит и в заголовке, и в тексте,
  // чтобы отсекать неплатёжеспособный трафик до клика.
  const hasWord = (sh) => /\p{L}/u.test(sh);
  titles.forEach((t, i) => texts.forEach((x, j) => {
    const a = shingles(t, 3);
    const b = shingles(x, 3);
    const common = [...a].filter((s) => b.has(s) && hasWord(s));
    if (common.length) {
      r.err(`${where} / пара З${i + 1}×Т${j + 1}`, `заголовок и текст повторяют «${common[0]}» — алгоритм соберёт эту пару, а повторы модерация не пропускает`);
    }
  }));

  const sl = ad.sitelinks ?? [];
  if (sl.length && sl.length < L.sitelinksMin) r.warn(`${where} / быстрые ссылки`, `${sl.length}, рекомендуется от ${L.sitelinksMin}`);
  if (sl.length > L.sitelinksMax) r.err(`${where} / быстрые ссылки`, `${sl.length}, лимит ${L.sitelinksMax}`);
  sl.forEach((s, i) => {
    if (len(s.title ?? '') > L.sitelinkTitleLen) r.err(`${where} / быстрая ссылка ${i + 1}`, `заголовок ${len(s.title)} знаков, лимит ${L.sitelinkTitleLen}: «${s.title}»`);
    if (len(s.desc ?? '') > L.sitelinkDescLen) r.err(`${where} / быстрая ссылка ${i + 1}`, `описание ${len(s.desc)} знаков, лимит ${L.sitelinkDescLen}`);
    if (!s.url) r.err(`${where} / быстрая ссылка ${i + 1}`, 'нет адреса');
  });
  if (sl.length) {
    const sum = sl.reduce((a, s) => a + len(s.title ?? ''), 0);
    if (sum > L.sitelinkTitlesSum) r.err(`${where} / быстрые ссылки`, `сумма заголовков ${sum} знаков, лимит ${L.sitelinkTitlesSum}`);
  }
}

export function checkCampaignFile(data) {
  const r = new Report();
  const campaigns = data.campaigns ?? [];
  if (!campaigns.length) r.err('файл', 'нет ни одной кампании');

  for (const c of campaigns) {
    const cn = c.name ?? '(без названия)';
    if (!c.name) r.err('кампания', 'нет названия');

    checkNegList(r, `${cn} / минус-фразы`, c.negativeKeywords, L.negCampaignLen);

    for (const g of c.groups ?? []) {
      const where = `${cn} / ${g.name ?? '(группа без названия)'}`;
      if (!g.name) r.err(cn, 'группа без названия — при создании обязательно');
      if (!g.url) r.err(where, 'нет ссылки — «Ссылка» обязательное поле');
      else if (len(g.url) > L.urlLen) r.err(where, `ссылка ${len(g.url)} знаков, лимит ${L.urlLen}`);
      else if (g.url.includes('{{')) r.warn(where, `ссылка содержит подстановку: «${g.url}» — заменить на реальный адрес до заливки`);

      const kws = g.keywords ?? [];
      if (!kws.length) r.err(where, 'нет ни одной фразы');
      if (kws.length > L.keywordsPerGroup) r.err(where, `${kws.length} фраз в группе, лимит ${L.keywordsPerGroup}`);
      else if (kws.length > 15) r.warn(where, `${kws.length} фраз в группе, ориентир 1–15 (YD23)`);
      kws.forEach((k) => {
        if (len(k) > L.keywordLen) r.err(`${where} / фраза`, `${len(k)} знаков, лимит ${L.keywordLen}`);
        const lw = longestWord(k);
        if (lw > L.keywordWord) r.err(`${where} / фраза`, `слово ${lw} знаков, лимит ${L.keywordWord}: «${k}»`);
        // «Не более 7 слов» — без стоп-слов, но какие слова Директ считает
        // стоповыми, в справке не перечислено, поэтому считаем все:
        // так строже и не даст словить отказ.
        const nw = words(k).length;
        if (nw > L.keywordWords) r.err(`${where} / фраза`, `${nw} слов, лимит ${L.keywordWords}: «${k}»`);
      });

      checkNegList(r, `${where} / минус-фразы группы`, g.negativeKeywords, L.negGroupLen);

      if (!g.ad) r.err(where, 'нет объявления');
      else checkAd(r, where, g.ad);
    }
  }
  return r;
}

// ── Печать всех комбинаций заголовок × текст ─────────────────────────────────
export function combinations(ad) {
  const out = [];
  (ad.titles ?? []).forEach((t, i) => (ad.texts ?? []).forEach((x, j) => {
    out.push({ i: i + 1, j: j + 1, title: t, text: x });
  }));
  return out;
}

// ── CLI ───────────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) {
  const file = process.argv[2];
  const showCombos = process.argv.includes('--combos');
  if (!file) {
    console.error('Использование: node check-limits.js <файл.json> [--combos]');
    process.exit(2);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    console.error(`Не читается ${file}: ${e.message}`);
    process.exit(2);
  }

  const r = checkCampaignFile(data);

  if (showCombos) {
    for (const c of data.campaigns ?? []) {
      for (const g of c.groups ?? []) {
        if (!g.ad) continue;
        const combos = combinations(g.ad);
        console.log(`\n=== ${c.name} / ${g.name}: ${combos.length} комбинаций ===`);
        combos.forEach(({ i, j, title, text }) => {
          console.log(`[З${i}×Т${j}] ${title}`);
          console.log(`         ${text}`);
        });
      }
    }
    console.log('');
  }

  if (r.warnings.length) {
    console.log(`Предупреждения (${r.warnings.length}):`);
    r.warnings.forEach((w) => console.log(`  ! ${w}`));
    console.log('');
  }
  if (r.errors.length) {
    console.log(`ОШИБКИ (${r.errors.length}):`);
    r.errors.forEach((e) => console.log(`  ✗ ${e}`));
    console.log('\nФайл не готов к заливке.');
    process.exit(1);
  }
  console.log('Лимиты в порядке: ошибок нет.');
}
