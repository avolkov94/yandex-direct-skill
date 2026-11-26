import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

function unzip(buffer) {
  const files = new Map();
  let end = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65_557); offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      end = offset;
      break;
    }
  }
  if (end === -1) throw new Error('XLSX: не найдена центральная директория ZIP');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let entry = 0; entry < count; entry += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('XLSX: повреждена центральная директория ZIP');
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`XLSX: повреждена локальная запись ${name}`);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(start, start + compressedSize);
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : null;
    if (!data) throw new Error(`XLSX: неподдерживаемое ZIP-сжатие ${method}`);
    files.set(name, data.toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function decode(value) {
  return String(value ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function attr(xml, name) {
  return new RegExp(`${name}="([^"]*)"`).exec(xml)?.[1] ?? '';
}

function parseSharedStrings(xml = '') {
  return [...xml.matchAll(/<si[\s>][\s\S]*?<\/si>/g)].map((match) =>
    [...match[0].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((item) => decode(item[1])).join(''));
}

function columnIndex(reference) {
  const letters = reference.match(/[A-Z]+/)?.[0] ?? 'A';
  return [...letters].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

function parseSheet(xml, shared) {
  const rows = [];
  for (const rowMatch of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNumber = Number(attr(rowMatch[1], 'r'));
    const rowBody = rowMatch[2] ?? '';
    const row = [];
    for (const cellMatch of rowBody.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attributes = cellMatch[1];
      const body = cellMatch[2] ?? '';
      const index = columnIndex(attr(attributes, 'r'));
      const type = attr(attributes, 't');
      let value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '';
      if (type === 's' && value !== '') value = shared[Number(value)] ?? '';
      else if (type === 'inlineStr') value = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((item) => decode(item[1])).join('');
      else value = decode(value);
      row[index] = value;
    }
    while (row.length && row.at(-1) === undefined) row.pop();
    rows[rowNumber - 1] = row.map((item) => item ?? '');
  }
  return Array.from({ length: rows.length }, (_, index) => rows[index] ?? []);
}

export function readWorkbook(file) {
  const files = unzip(readFileSync(file));
  const workbook = files.get('xl/workbook.xml');
  const relationships = files.get('xl/_rels/workbook.xml.rels');
  if (!workbook || !relationships) throw new Error(`${file}: повреждённый XLSX`);
  const shared = parseSharedStrings(files.get('xl/sharedStrings.xml'));
  const targets = new Map([...relationships.matchAll(/<Relationship\b[^>]*\/>/g)].map((item) => [attr(item[0], 'Id'), attr(item[0], 'Target')]));
  const sheets = [];
  for (const match of workbook.matchAll(/<sheet\b[^>]*\/>/g)) {
    const name = decode(attr(match[0], 'name'));
    const target = targets.get(attr(match[0], 'r:id'));
    const normalized = target?.startsWith('/') ? target.slice(1) : target?.startsWith('xl/') ? target : `xl/${target}`;
    const xml = files.get(normalized);
    if (!xml) throw new Error(`${file}: не найдена вкладка ${name}`);
    sheets.push({ name, rows: parseSheet(xml, shared) });
  }
  return { sheets };
}
