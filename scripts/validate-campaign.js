#!/usr/bin/env node
// Проверка структуры кампании до заливки. Дополняет check-limits.js:
// тот считает знаки, этот ищет логические ошибки, из-за которых кампания
// работает не так, как задумано.
//
// Использование: node validate-campaign.js <кампания.json>

import { readFileSync } from 'node:fs';
import { checkCampaignFile } from './check-limits.js';

const norm = (s) => s.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
const wordsOf = (s) => norm(s).split(' ').filter(Boolean);

// Минус-слово блокирует фразу, если каждое его слово находится в фразе.
// Одиночные минус-слова сравниваем по началу слова: в списках они часто
// заданы основой («одномоментн», «съемн»), и Директ понимает их как основу.
function negativeBlocks(neg, phrase) {
  const nw = wordsOf(neg);
  if (!nw.length) return false;
  const pw = wordsOf(phrase);
  return nw.every((n) => pw.some((p) => p === n || p.startsWith(n)));
}

export function validate(cfg) {
  const errors = [];
  const warnings = [];
  const err = (m) => errors.push(m);
  const warn = (m) => warnings.push(m);

  // 1. Лимиты — переиспользуем счётчик, чтобы правила жили в одном месте
  const limits = checkCampaignFile(cfg);
  limits.errors.forEach(err);
  limits.warnings.forEach(warn);

  const campaigns = cfg.campaigns ?? [];

  // 2. Дубли фраз между группами — в пределах одного региона: кампании
  // на разные регионы в одном аукционе не встречаются и не конкурируют
  const seen = new Map();
  for (const c of campaigns) {
    const region = c.region ?? cfg.region ?? '';
    for (const g of c.groups ?? []) {
      for (const kw of g.keywords ?? []) {
        const key = `${region}\u0000${norm(kw)}`;
        const where = `${c.name} / ${g.name}`;
        if (seen.has(key)) err(`дубль фразы «${kw}»: ${seen.get(key)} и ${where} — группы будут конкурировать между собой`);
        else seen.set(key, where);
      }
    }
  }

  // 3. Кросс-минусовка: фраза одной группы вложена во фразу другой.
  // Только для кампаний с показами на поиске: в сетях фраза задаёт тематику
  // площадки, а не перехватывает запрос, поэтому за один запрос группы
  // не конкурируют и минусовать друг друга им нечем
  // (skill/references/negative-base.md, «На поиске минус-слово убирает запрос.
  // В сетях — площадку»).
  for (const c of campaigns) {
    if (c.placements === 'network') continue;
    const groups = c.groups ?? [];
    for (const a of groups) {
      for (const b of groups) {
        if (a === b) continue;
        for (const ka of a.keywords ?? []) {
          const wa = new Set(wordsOf(ka));
          for (const kb of b.keywords ?? []) {
            const wb = wordsOf(kb);
            if (wb.length <= wa.size) continue;
            if (![...wa].every((w) => wb.includes(w))) continue;
            // «имплантация зубов» ⊂ «имплантация зубов цена»: группе A нужен минус,
            // который рубит длинный запрос и не рубит её собственную фразу.
            // Проверяем минус целиком по запросу, а не по каждому лишнему слову:
            // иначе минус-фраза из двух слов («визовый центр») не засчитывается,
            // хотя в Директе она этот запрос блокирует.
            const extra = wb.filter((w) => !wa.has(w));
            const negs = [...(a.negativeKeywords ?? []), ...(c.negativeKeywords ?? [])];
            const covered = negs.some((n) => negativeBlocks(n, kb) && !negativeBlocks(n, ka));
            if (!covered) {
              err(`нет кросс-минусовки: «${ka}» (${a.name}) перехватит запрос «${kb}» (${b.name}) — добавить в ${a.name} минус ${extra.map((w) => `-${w}`).join(' ')}`);
            }
          }
        }
      }
    }
  }

  // 4. Фраза, заблокированная собственными минус-словами
  for (const c of campaigns) {
    for (const g of c.groups ?? []) {
      const negs = [...(g.negativeKeywords ?? []), ...(c.negativeKeywords ?? [])];
      for (const kw of g.keywords ?? []) {
        const hit = negs.find((n) => negativeBlocks(n, kw));
        if (hit) err(`фраза «${kw}» (${c.name} / ${g.name}) полностью заблокирована собственным минус-словом «${hit}» — показов не будет`);
      }
    }
  }

  // 4b. Оператор «+» в минус-фразе.
  // Живой ответ API 26.08.2026 на campaigns.add с минус-фразой «18+»:
  // «5002 Используются недопустимые символы. Неправильное использование знака "+"
  // в минус-фразах: 18+». Плюс фиксирует стоп-слово и ставится ПЕРЕД словом
  // («+в», «+для»); плюс в конце или сам по себе кампанию создать не даст.
  const badPlus = (n) => /\+(?![\wа-яёА-ЯЁ])|(?<=[\wа-яёА-ЯЁ])\+/.test(n);
  for (const c of campaigns) {
    for (const n of c.negativeKeywords ?? []) {
      if (badPlus(n)) err(`${c.name}: минус-фраза «${n}» — знак «+» ставится только перед словом, API отклонит кампанию`);
    }
    for (const g of c.groups ?? []) {
      for (const n of g.negativeKeywords ?? []) {
        if (badPlus(n)) err(`${c.name} / ${g.name}: минус-фраза «${n}» — знак «+» ставится только перед словом, API отклонит кампанию`);
      }
    }
  }

  // 5. Ссылки и UTM
  const utm = cfg.utm ?? '';
  if (!utm) warn('в файле нет шаблона UTM — разбор в Метрике придётся собирать руками');
  for (const c of campaigns) {
    for (const g of c.groups ?? []) {
      if (!g.url) err(`${c.name} / ${g.name}: нет ссылки`);
      for (const s of g.ad?.sitelinks ?? []) {
        if (!s.url) err(`${c.name} / ${g.name}: быстрая ссылка «${s.title}» без адреса`);
      }
    }
  }

  // 6. Фразы без объявления и объявления без фраз
  for (const c of campaigns) {
    for (const g of c.groups ?? []) {
      if (!(g.keywords ?? []).length) err(`${c.name} / ${g.name}: группа без фраз`);
      if (!g.ad) err(`${c.name} / ${g.name}: группа без объявления`);
    }
  }

  // 7. Стратегия и ставки
  for (const c of campaigns) {
    const auto = !/ручным/i.test(c.strategy?.type ?? '');
    if (auto) {
      for (const g of c.groups ?? []) {
        if (g.bid != null) warn(`${c.name} / ${g.name}: задана ставка, но стратегия автоматическая — столбец «Ставка» будет проигнорирован`);
      }
    }
    if (!c.strategy?.type) warn(`${c.name}: стратегия не указана`);
  }

  // 8. Кампании, помеченные как заблокированные
  for (const c of campaigns) {
    if (c.blockedBy) warn(`${c.name}: помечена как заблокированная — ${c.blockedBy}`);
  }

  return { errors, warnings };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) {
  const file = process.argv[2];
  if (!file) {
    console.error('Использование: node validate-campaign.js <кампания.json>');
    process.exit(2);
  }
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  const { errors, warnings } = validate(cfg);

  const nCamp = (cfg.campaigns ?? []).length;
  const nGroups = (cfg.campaigns ?? []).reduce((a, c) => a + (c.groups ?? []).length, 0);
  const nKw = (cfg.campaigns ?? []).reduce((a, c) => a + (c.groups ?? []).reduce((b, g) => b + (g.keywords ?? []).length, 0), 0);
  console.log(`Проверяю: ${nCamp} кампаний, ${nGroups} групп, ${nKw} фраз\n`);

  if (warnings.length) {
    console.log(`Предупреждения (${warnings.length}):`);
    warnings.forEach((w) => console.log(`  ! ${w}`));
    console.log('');
  }
  if (errors.length) {
    console.log(`ОШИБКИ (${errors.length}):`);
    errors.forEach((e) => console.log(`  ✗ ${e}`));
    console.log('\nЗаливать нельзя.');
    process.exit(1);
  }
  console.log('Ошибок нет. Файл можно собирать: node build-campaign.js <файл> --landing https://домен');
}
