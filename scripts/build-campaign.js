#!/usr/bin/env node
// Сборка файла кампании для импорта в Директ Коммандер (режим Б).
// Правила формата — skill/references/file-format.md (сверено 2026-08-10):
// XLSX — одна кампания на файл; CSV — табуляция, UTF-8, можно несколько кампаний;
// заголовки столбцов по-русски; столбцы «только чтение» не заполняются вообще.
//
// Использование:
//   node build-campaign.js <кампания.json> [--out каталог] [--landing https://...]

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import writeXlsxFile from 'write-excel-file/node';

// ── Столбцы. Порядок значения не имеет, но держим человеческий: сначала
// структура, потом объявление, потом расширения. Столбцы «только чтение»
// (ID, статусы, длины, № заказа, валюта, возрастные ограничения) не выводим.
const COLUMNS = [
  'Тип кампании',
  'Название группы',
  'Номер группы',
  'Доп. объявление группы',
  'Тип объявления',
  'Фраза (с минус-словами)',
  'Минус-фразы на кампанию',
  'Минус-фразы на группу',
  'Регион',
  'Заголовок 1', 'Заголовок 2', 'Заголовок 3', 'Заголовок 4',
  'Заголовок 5', 'Заголовок 6', 'Заголовок 7',
  'Текст 1', 'Текст 2', 'Текст 3',
  // Изображения нужны кампаниям в сетях: без них комбинаторное объявление
  // показывается только на редких текстовых площадках. В формате Коммандера
  // это ссылка на изображение (references/file-format.md).
  'Изображение 1', 'Изображение 2', 'Изображение 3', 'Изображение 4', 'Изображение 5',
  'Ссылка',
  'Отображаемая ссылка',
  'Заголовки быстрых ссылок',
  'Описания быстрых ссылок',
  'Адреса быстрых ссылок',
  'Уточнения',
];

// UTM вставляется ПЕРЕД якорем, иначе параметры уедут внутрь #anchor
// и Метрика их не увидит.
export function withUtm(url, utm) {
  if (!utm) return url;
  const hash = url.indexOf('#');
  let base = hash === -1 ? url : url.slice(0, hash);
  const frag = hash === -1 ? '' : url.slice(hash);
  // https://домен?utm=… формально валиден, но выглядит поломкой; добавляем корень
  if (/^https?:\/\/[^/?]+$/.test(base)) base += '/';
  const sep = base.includes('?') ? (base.endsWith('?') || base.endsWith('&') ? '' : '&') : '';
  const tail = sep ? utm.replace(/^\?/, '') : utm;
  return base + tail + frag;
}

const SITELINK_SEP = '||';

export function buildRows(campaign, cfg) {
  const rows = [];
  const utm = cfg.utm ?? '';
  // регион задаётся у кампании, если в файле их несколько на разные гео;
  // cfg.region — запасное значение для файлов с одним регионом
  const region = campaign.region ?? cfg.region ?? '';
  const negCampaign = (campaign.negativeKeywords ?? []).join(', ');
  // База для изображений: в файле у объявления лежит имя файла, а Коммандеру
  // нужна ссылка. Базы нет — столбцы остаются пустыми, изображения грузятся
  // руками в интерфейсе (см. предупреждение в main()).
  const imagesBase = (cfg.imagesBase ?? '').replace(/\/$/, '');
  const imageUrl = (name) => (/^https?:\/\//.test(name) ? name : (imagesBase ? `${imagesBase}/${name}` : ''));
  let groupNo = 0;
  let firstRow = true;

  for (const g of campaign.groups ?? []) {
    groupNo += 1;
    const ad = g.ad ?? {};
    const titles = ad.titles ?? [];
    const texts = ad.texts ?? [];
    const sl = ad.sitelinks ?? [];
    const images = (ad.images ?? []).map(imageUrl);
    const url = withUtm(g.url, utm);

    for (const kw of g.keywords ?? []) {
      const row = {
        // «Тип кампании» и «Тип объявления» — только при создании, значения
        // берутся из вкладки «Словарь значений полей» Коммандера. Пишем в первой
        // строке файла: этого достаточно, чтобы Коммандер понял, что создаём.
        'Тип кампании': firstRow ? 'Единая перфоманс-кампания' : '',
        'Название группы': g.name,
        'Номер группы': String(groupNo),
        'Доп. объявление группы': '-',
        'Тип объявления': firstRow ? 'Комбинаторное' : '',
        'Фраза (с минус-словами)': kw,
        // Минус-фразы кампании — один раз на файл, иначе дублируются
        'Минус-фразы на кампанию': firstRow ? negCampaign : '',
        'Минус-фразы на группу': (g.negativeKeywords ?? []).join(', '),
        'Регион': region,
        'Ссылка': url,
        'Отображаемая ссылка': ad.displayUrl ?? '',
        'Заголовки быстрых ссылок': sl.map((s) => s.title).join(SITELINK_SEP),
        'Описания быстрых ссылок': sl.map((s) => s.desc ?? '').join(SITELINK_SEP),
        'Адреса быстрых ссылок': sl.map((s) => withUtm(s.url, utm)).join(SITELINK_SEP),
        'Уточнения': (ad.callouts ?? []).join(SITELINK_SEP),
      };
      // Главное объявление дублируется во всех строках фраз группы — так делает
      // и сам Коммандер при экспорте (references/file-format.md, «Типы строк»).
      for (let i = 0; i < 7; i += 1) row[`Заголовок ${i + 1}`] = titles[i] ?? '';
      for (let i = 0; i < 3; i += 1) row[`Текст ${i + 1}`] = texts[i] ?? '';
      for (let i = 0; i < 5; i += 1) row[`Изображение ${i + 1}`] = images[i] ?? '';
      rows.push(row);
      firstRow = false;
    }
  }
  return rows;
}

const csvCell = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');

export function toCsv(rows) {
  const out = [COLUMNS.join('\t')];
  for (const r of rows) out.push(COLUMNS.map((c) => csvCell(r[c])).join('\t'));
  return out.join('\r\n') + '\r\n';
}

const slug = (s) => s.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase();

async function main() {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith('--'));
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx !== -1 ? argv[outIdx + 1] : 'build';
  const landIdx = argv.indexOf('--landing');
  const landing = landIdx !== -1 ? argv[landIdx + 1] : null;
  const imgIdx = argv.indexOf('--images-base');
  const imagesBase = imgIdx !== -1 ? argv[imgIdx + 1] : null;

  if (!file) {
    console.error('Использование: node build-campaign.js <кампания.json> [--out каталог] [--landing https://...] [--images-base https://...]');
    process.exit(2);
  }

  let raw = readFileSync(file, 'utf8');
  if (landing) raw = raw.split('{{LANDING}}').join(landing.replace(/\/$/, ''));
  const cfg = JSON.parse(raw);
  if (imagesBase) cfg.imagesBase = imagesBase;

  // Изображения объявлены, а базы нет: файл соберётся, но картинок в нём
  // не будет — молчать об этом нельзя, в сетях объявление без изображения
  // почти не показывается.
  const withImages = (cfg.campaigns ?? []).some((c) => (c.groups ?? []).some((g) => (g.ad?.images ?? []).length));
  if (withImages && !cfg.imagesBase) {
    console.log('! У объявлений есть изображения, но не задан --images-base:');
    console.log('  столбцы «Изображение 1-5» останутся пустыми, картинки грузить руками в интерфейсе.');
  }

  const left = (JSON.stringify(cfg).match(/\{\{[^}]+\}\}/g) ?? []);
  if (left.length) {
    console.error(`В файле остались незамещённые подстановки: ${[...new Set(left)].join(', ')}`);
    console.error('Передайте реальный адрес: --landing https://домен');
    process.exit(2);
  }

  mkdirSync(outDir, { recursive: true });
  const stem = basename(file).replace(/\.json$/, '');

  // CSV — все кампании одним файлом (формат это разрешает).
  const allRows = [];
  for (const c of cfg.campaigns ?? []) allRows.push(...buildRows(c, cfg));
  const csvPath = join(outDir, `${stem}.csv`);
  // BOM не ставим: Коммандер ждёт чистый UTF-8.
  writeFileSync(csvPath, toCsv(allRows), 'utf8');
  console.log(`CSV (табуляция, UTF-8, ${allRows.length} строк): ${csvPath}`);

  // XLSX — по одному файлу на кампанию: «Файл содержит данные одной кампании».
  for (const c of cfg.campaigns ?? []) {
    const rows = buildRows(c, cfg);
    const sheet = [
      COLUMNS.map((c2) => ({ value: c2, fontWeight: 'bold' })),
      ...rows.map((r) => COLUMNS.map((c2) => ({ value: String(r[c2] ?? ''), type: String }))),
    ];
    const path = join(outDir, `${stem}--${slug(c.name)}.xlsx`);
    // write-excel-file 4.x: опции filePath больше нет, файл пишется через .toFile()
    await writeXlsxFile(sheet, { sheet: 'Тексты' }).toFile(path);
    console.log(`XLSX (одна кампания, ${rows.length} строк): ${path}`);
  }

  console.log('\nПеред заливкой прогнать: node validate-campaign.js ' + file);
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (isMain) main().catch((e) => { console.error(e.message); process.exit(1); });
