#!/usr/bin/env node
// Проверка собранных файлов на соответствие формату Директ Коммандера.
// Живой импорт этим не заменяется — Коммандер существует только для Windows
// и macOS. Но всё, что описано на странице формата, проверяется здесь автоматом,
// и это ловит расхождения до того, как Владелец откроет Коммандер.
//
// Использование: node verify-build.mjs <каталог сборки>

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

// Полный список столбцов со страницы формата файла (сверено 2026-08-10,
// yandex.ru/support/direct-commander-new/ru/advanced/file-format).
const DOCUMENTED = new Set([
  'Тип кампании', '№ заказа', 'Минус-фразы на кампанию', 'Валюта',
  'Доп. объявление группы', 'Тип объявления', 'ID группы', 'Название группы',
  'Номер группы', 'ID фразы', 'Фраза (с минус-словами)', 'ID объявления',
  'Заголовок 1', 'Заголовок 2', 'Заголовок 3', 'Заголовок 4', 'Заголовок 5',
  'Заголовок 6', 'Заголовок 7', 'Текст 1', 'Текст 2', 'Текст 3',
  'Длина заголовка', 'Длина текста',
  'Изображение 1', 'Изображение 2', 'Изображение 3', 'Изображение 4', 'Изображение 5',
  'Статус модерации ассетов', 'Ссылка', 'Отображаемая ссылка', 'Регион',
  'Организация Яндекс Бизнеса', 'Ставка', 'Ставка в сетях',
  'Статус объявления', 'Статус фразы',
  'Заголовки быстрых ссылок', 'Описания быстрых ссылок', 'Адреса быстрых ссылок',
  'Параметр 1', 'Параметр 2', 'Метки', 'Уточнения', 'Минус-фразы на группу',
  'Возрастные ограничения', 'Изображение',
]);

// Столбцы «только чтение» — их нельзя заполнять вообще: «Удаление ID приводит
// к созданию новых объектов и удалению старых».
const READ_ONLY = new Set([
  '№ заказа', 'Валюта', 'ID группы', 'ID фразы', 'ID объявления',
  'Длина заголовка', 'Длина текста', 'Статус модерации ассетов',
  'Статус объявления', 'Статус фразы', 'Возрастные ограничения',
]);

const errors = [];
const notes = [];
const err = (m) => errors.push(m);
const ok = (m) => notes.push(m);

// ── Минимальный читатель XLSX: ZIP + XML, без зависимостей ───────────────────
function unzip(buf) {
  const files = new Map();
  // Идём по Central Directory: там лежат смещения локальных заголовков
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error('не найден конец ZIP-архива');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('битая запись Central Directory');
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    files.set(name, method === 0 ? raw : inflateRawSync(raw));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const unescapeXml = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&amp;/g, '&');

function readXlsx(path) {
  const files = unzip(readFileSync(path));
  const wb = files.get('xl/workbook.xml').toString('utf8');
  const sheetName = unescapeXml((wb.match(/<sheet[^>]*name="([^"]*)"/) ?? [])[1] ?? '');
  const ssXml = files.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  const shared = [...ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unescapeXml(t[1])).join(''));
  const sheetXml = files.get('xl/worksheets/sheet1.xml').toString('utf8');
  const rows = [...sheetXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
    // Атрибуты ячейки забираем целиком и только потом ищем в них t="…":
    // необязательная группа внутри <c[^>]*> съедается соседним [^>]*
    // и тип теряется — из-за этого раньше вместо строк выводились индексы.
    [...r[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)].map(([, attrs, inner]) => {
      const type = (attrs.match(/\bt="([^"]+)"/) ?? [])[1];
      const v = (inner.match(/<v>([\s\S]*?)<\/v>/) ?? [])[1];
      const isT = (inner.match(/<t[^>]*>([\s\S]*?)<\/t>/) ?? [])[1];
      if (type === 's' && v != null) return shared[+v] ?? '';
      if (isT != null) return unescapeXml(isT);
      return v != null ? unescapeXml(v) : '';
    }),
  );
  return { sheetName, rows };
}

// ── Проверки ─────────────────────────────────────────────────────────────────
function checkHeaders(where, headers) {
  const unknown = headers.filter((h) => !DOCUMENTED.has(h));
  if (unknown.length) err(`${where}: столбцы, которых нет в справке: ${unknown.join(', ')}`);
  else ok(`${where}: все ${headers.length} столбцов есть в списке справки`);

  const forbidden = headers.filter((h) => READ_ONLY.has(h));
  if (forbidden.length) err(`${where}: выведены столбцы «только чтение»: ${forbidden.join(', ')}`);
  else ok(`${where}: столбцов «только чтение» нет`);

  const dupes = headers.filter((h, i) => headers.indexOf(h) !== i);
  if (dupes.length) err(`${where}: повторяющиеся столбцы: ${[...new Set(dupes)].join(', ')}`);

  for (const must of ['Доп. объявление группы', 'Название группы', 'Заголовок 1', 'Текст 1', 'Ссылка']) {
    if (!headers.includes(must)) err(`${where}: нет обязательного столбца «${must}»`);
  }
}

const dir = process.argv[2];
if (!dir) {
  console.error('Использование: node verify-build.mjs <каталог сборки>');
  process.exit(2);
}

const files = readdirSync(dir);
const csvs = files.filter((f) => f.endsWith('.csv'));
const xlsxs = files.filter((f) => f.endsWith('.xlsx'));

if (!csvs.length) err('в каталоге нет ни одного CSV');
if (!xlsxs.length) err('в каталоге нет ни одного XLSX');

let csvRows = 0;
for (const f of csvs) {
  const buf = readFileSync(join(dir, f));
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) err(`${f}: файл начинается с BOM, нужен чистый UTF-8`);
  else ok(`${f}: BOM нет`);

  const text = buf.toString('utf8');
  if (text !== Buffer.from(text, 'utf8').toString('utf8')) err(`${f}: не декодируется как UTF-8`);
  if (!text.includes('\r\n')) err(`${f}: нет CRLF-переводов строк`);
  else ok(`${f}: переводы строк CRLF`);

  const lines = text.split('\r\n').filter((l) => l.length);
  const headers = lines[0].split('\t');
  if (headers.length < 2) err(`${f}: заголовок не разделён табуляцией`);
  else ok(`${f}: разделитель — табуляция, ${headers.length} столбцов`);
  checkHeaders(f, headers);

  csvRows = lines.length - 1;
  const badWidth = lines.filter((l) => l.split('\t').length !== headers.length).length;
  if (badWidth) err(`${f}: ${badWidth} строк с числом полей, отличным от заголовка`);
  else ok(`${f}: во всех ${csvRows} строках столько же полей, сколько в заголовке`);

  // Обязательные поля не должны быть пустыми в строках фраз
  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  let emptyRequired = 0;
  for (const l of lines.slice(1)) {
    const c = l.split('\t');
    for (const must of ['Название группы', 'Заголовок 1', 'Текст 1', 'Ссылка', 'Фраза (с минус-словами)']) {
      if (!c[idx[must]]) emptyRequired += 1;
    }
  }
  if (emptyRequired) err(`${f}: ${emptyRequired} пустых обязательных полей`);
  else ok(`${f}: обязательные поля заполнены во всех строках`);

  // Разделитель расширений — ровно две вертикальные черты без пробелов
  const slIdx = idx['Заголовки быстрых ссылок'];
  const bad = lines.slice(1).filter((l) => {
    const v = l.split('\t')[slIdx] ?? '';
    return v && (/\s\|\|/.test(v) || /\|\|\s/.test(v) || /\|{3,}/.test(v) || /(^|[^|])\|([^|]|$)/.test(v));
  }).length;
  if (bad) err(`${f}: ${bad} строк с некорректным разделителем быстрых ссылок`);
  else ok(`${f}: разделитель расширений «||» корректен`);
}

let xlsxRows = 0;
for (const f of xlsxs) {
  let x;
  try {
    x = readXlsx(join(dir, f));
  } catch (e) {
    err(`${f}: файл не читается как XLSX — ${e.message}`);
    continue;
  }
  if (x.sheetName !== 'Тексты') err(`${f}: лист называется «${x.sheetName}», Коммандер ждёт «Тексты»`);
  else ok(`${f}: лист «Тексты»`);
  if (!x.rows.length) { err(`${f}: в листе нет строк`); continue; }
  checkHeaders(f, x.rows[0]);
  xlsxRows += x.rows.length - 1;
  ok(`${f}: ${x.rows.length - 1} строк данных`);
}

if (csvRows && xlsxRows && csvRows !== xlsxRows) {
  err(`сумма строк XLSX (${xlsxRows}) не совпадает с CSV (${csvRows}) — файлы собраны из разных данных`);
} else if (csvRows) {
  ok(`строк в CSV и суммарно в XLSX совпадает: ${csvRows}`);
}

console.log(`Проверки пройдены (${notes.length}):`);
notes.forEach((n) => console.log(`  ✓ ${n}`));
if (errors.length) {
  console.log(`\nОШИБКИ (${errors.length}):`);
  errors.forEach((e) => console.log(`  ✗ ${e}`));
  console.log('\nФайл не соответствует формату — Коммандер, скорее всего, откажется.');
  process.exit(1);
}
console.log('\nФормат соответствует описанному в справке. Живой импорт этим не заменяется.');
