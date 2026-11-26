import { mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import writeXlsxFile from 'write-excel-file/node';
import { buildManifest, hashObject, resolveHref, validateProject, writeJsonAtomic } from './core.mjs';
import { readWorkbook } from './xlsx-reader.mjs';

export const COMMANDER_HEADER_TOP = [
  'Доп. объявление группы', 'Тип объявления', 'ID группы', 'Название группы', 'Номер группы', 'ID фразы',
  'Фраза (с минус-словами)', 'ID объявления', 'Комбинаторика', ...Array(31).fill(''),
  'Ссылка', 'Отображаемая ссылка', 'Регион', 'Организация Яндекс Бизнеса', 'Ставка', 'Ставка в сетях',
  'Статус объявления ', 'Статус фразы', 'Заголовки быстрых ссылок', 'Описания быстрых ссылок',
  'Адреса быстрых ссылок', 'Параметр 1', 'Параметр 2', 'Метки', 'Изображение',
  'Статус модерации креатива', 'Уточнения', 'Минус-фразы на группу', 'Возрастные ограничения',
];

export const COMMANDER_HEADER_BOTTOM = [
  '', '', '', '', '', '', '', '',
  'Заголовок 1', 'Заголовок 2', 'Заголовок 3', 'Заголовок 4', 'Заголовок 5', 'Заголовок 6', 'Заголовок 7',
  'Текст 1', 'Текст 2', 'Текст 3',
  'Длина заголовка 1', 'Длина заголовка 2', 'Длина заголовка 3', 'Длина заголовка 4', 'Длина заголовка 5', 'Длина заголовка 6', 'Длина заголовка 7',
  'Длина текста 1', 'Длина текста 2', 'Длина текста 3',
  'Изображение 1', 'Изображение 2', 'Изображение 3', 'Изображение 4', 'Изображение 5',
  'Вертикальное видео 1', 'Вертикальное видео 2', 'Квадратное видео 1', 'Квадратное видео 2',
  'Горизонтальное видео 1', 'Горизонтальное видео 2', 'Причины отклонения',
  '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '',
];

function slug(value) {
  return value.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase();
}

function joined(items) {
  return items.filter(Boolean).join('||');
}

function rowFor(project, campaign, group, ad, keyword, groupNumber, extra = false) {
  const titles = [...ad.titles, ...Array(7).fill('')].slice(0, 7);
  const texts = [...ad.texts, ...Array(3).fill('')].slice(0, 3);
  const images = [...(ad.imageHashes ?? []), ...Array(5).fill('')].slice(0, 5);
  const videos = [...(ad.videoExtensionIds ?? []), ...Array(6).fill('')].slice(0, 6);
  const href = resolveHref(project, ad.href, project.landing.trackingParams);
  const row = [
    extra ? '+' : '-', 'Комбинаторное', '', group.name, groupNumber, '', keyword ?? '', '',
    ...titles, ...texts,
    ...titles.map((item) => item ? item.length : ''),
    ...texts.map((item) => item ? item.length : ''),
    ...images,
    ...videos.map(String),
    '', href, ad.displayUrlPath ?? '', (campaign.regionNames ?? []).join(', '), ad.businessId ?? '', '', '', '', '',
    joined(ad.sitelinks.map((item) => item.title)),
    joined(ad.sitelinks.map((item) => item.description)),
    joined(ad.sitelinks.map((item) => resolveHref(project, item.href, project.landing.trackingParams))),
    '', '', '', '', '', joined(ad.callouts), group.negativeKeywords.join(', '), '',
  ];
  if (row.length !== 59) throw new Error(`Внутренняя ошибка Commander: строка содержит ${row.length} столбцов вместо 59`);
  return row;
}

function campaignSheet(project, campaign) {
  if (!(campaign.regionNames ?? []).length) throw new Error(`${campaign.key}: для Коммандера обязательны regionNames`);
  const rows = [
    [], [], [], [], [],
    [{ value: 'Предложение текстовых блоков для кампании', fontWeight: 'bold', columnSpan: 8 }],
    ['', '', '', 'Тип кампании:', 'Единая перфоманс-кампания'],
    ['', '', '', '№ заказа:', '', '', 'Валюта:', project.economics.currency],
    ['', '', '', 'Минус-фразы на кампанию:', campaign.negativeKeywords.join(', ')],
    COMMANDER_HEADER_TOP.map((value) => ({ value, fontWeight: 'bold', backgroundColor: '#E6E6E6', wrap: true })),
    COMMANDER_HEADER_BOTTOM.map((value) => ({ value, fontWeight: 'bold', backgroundColor: '#F2F2F2', wrap: true })),
  ];
  campaign.groups.forEach((group, groupIndex) => {
    const keywords = group.keywords.length ? group.keywords : [''];
    keywords.forEach((keyword, keywordIndex) => {
      rows.push(rowFor(project, campaign, group, group.ads[0], keyword, groupIndex + 1, false));
      if (keywordIndex === 0) {
        group.ads.slice(1).forEach((ad) => rows.push(rowFor(project, campaign, group, ad, '', groupIndex + 1, true)));
      }
    });
  });
  return rows;
}

function regionsSheet(campaign) {
  return [
    [], [],
    ['', { value: 'Регионы', fontWeight: 'bold' }],
    [],
    ...campaign.regionNames.map((name) => ['', name]),
  ];
}

function dictionarySheet() {
  return [
    [],
    ['', { value: 'Тип кампании', fontWeight: 'bold' }],
    ['', 'Единая перфоманс-кампания'],
    [],
    ['', { value: 'Тип объявления', fontWeight: 'bold' }],
    ['', 'Комбинаторное'],
  ];
}

export async function buildCommander(project, outDir) {
  const validation = validateProject(project);
  if (!validation.ok) throw new Error(`Сборка запрещена: ${validation.errors.join('; ')}`);
  mkdirSync(outDir, { recursive: true });
  const files = [];
  for (const campaign of project.campaigns) {
    const path = resolve(outDir, `${slug(project.project.key)}--${slug(campaign.key)}.xlsx`);
    await writeXlsxFile([
      { data: campaignSheet(project, campaign), sheet: 'Тексты', columns: Array.from({ length: 59 }, () => ({ width: 18 })) },
      { data: regionsSheet(campaign), sheet: 'Регионы' },
      { data: dictionarySheet(), sheet: 'Словарь значений полей' },
    ], { fontFamily: 'Arial', fontSize: 10 }).toFile(path);
    const check = verifyCommanderFile(path, project, campaign.key);
    if (!check.ok) throw new Error(`Commander round-trip: ${check.errors.join('; ')}`);
    files.push({ campaignKey: campaign.key, path: basename(path), sha256: hashObject(readWorkbook(path)) });
  }
  const manifest = buildManifest(project, 'commander', files);
  const manualSetup = { sourceHash: manifest.sourceHash, status: 'required_before_upload', campaigns: project.campaigns.map((campaign) => ({ campaignKey: campaign.key, name: campaign.name, placements: campaign.placements, strategy: campaign.strategy, regionIds: campaign.regionIds, regionNames: campaign.regionNames, startDate: project.release.startDate, timeZone: project.release.timeZone, measurement: project.measurement, trackingParams: project.landing.trackingParams, autoRecommendations: false, experiment: campaign.experiment ?? null, groups: campaign.groups.map((group) => ({ key: group.key, name: group.name, autotargeting: group.autotargeting })) })) };
  writeJsonAtomic(join(outDir, 'manual-setup.json'), manualSetup);
  manifest.manualSetup = { path: 'manual-setup.json', sha256: hashObject(manualSetup) };
  manifest.releaseState = 'local_package_verified_manual_setup_required';
  writeJsonAtomic(join(outDir, 'manifest.json'), manifest);
  return manifest;
}

export function verifyCommanderFile(file, project, campaignKey) {
  const workbook = readWorkbook(file);
  const errors = [];
  const names = workbook.sheets.map((item) => item.name);
  for (const required of ['Тексты', 'Регионы', 'Словарь значений полей']) {
    if (!names.includes(required)) errors.push(`нет вкладки «${required}»`);
  }
  const text = workbook.sheets.find((item) => item.name === 'Тексты');
  if (text) {
    if (text.rows[5]?.[0] !== 'Предложение текстовых блоков для кампании') errors.push('строка 6: нет служебного заголовка');
    if (text.rows[6]?.[3] !== 'Тип кампании:') errors.push('строка 7: нет метаданных типа кампании');
    if (text.rows[9]?.length !== 59 || text.rows[10]?.length !== 59) errors.push('шапка должна содержать 59 столбцов в строках 10–11');
    if (text.rows[9]?.[8] !== 'Комбинаторика' || text.rows[10]?.[8] !== 'Заголовок 1') errors.push('двухуровневая шапка комбинаторики повреждена');
    if (text.rows.length < 12) errors.push('нет строк объявлений');
  }
  if (project) {
    const campaign = project.campaigns.find((item) => item.key === campaignKey);
    if (!campaign) errors.push('неизвестная campaignKey для сверки');
    else if (text) {
      const cells = (rows) => rows.map((row) => {
        const values = row.map((cell) => cell && typeof cell === 'object' ? cell.value : cell).map((cell) => cell == null ? '' : String(cell));
        while (values.at(-1) === '') values.pop();
        return values;
      });
      const expected = campaignSheet(project, campaign);
      if (hashObject(cells(text.rows.slice(8))) !== hashObject(cells(expected.slice(8)))) errors.push('данные XLSX отличаются от проекта: минуса, шапка, группы, фразы или объявления');
      const regions = workbook.sheets.find((item) => item.name === 'Регионы');
      if (regions && hashObject(cells(regions.rows)) !== hashObject(cells(regionsSheet(campaign)))) errors.push('регионы XLSX отличаются от проекта');
    }
  }
  return { ok: errors.length === 0, scope: project ? 'project_content' : 'format_only', errors, workbook };
}
