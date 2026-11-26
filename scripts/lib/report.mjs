import { calculateEconomics } from './core.mjs';
import { verifyOfflineEvidence } from './operations.mjs';

const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const shown = (value, suffix = '') => value == null ? 'нет данных' : `${format.format(value)}${suffix}`;
const divide = (a, b, scale = 1) => a != null && b != null && b > 0 ? a / b * scale : null;
const sumKnown = (rows, key) => rows.length && rows.every((row) => row[key] != null) ? rows.reduce((sum, row) => sum + row[key], 0) : null;

function metric(stats, key) {
  const value = stats[key];
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Отчёт: ${key} должен быть неотрицательным числом или null`);
  if (['rawLeads', 'validLeads', 'qualifiedLeads', 'sales'].includes(key) && !Number.isInteger(value)) throw new Error(`Отчёт: ${key} должен быть целым`);
  return value;
}

export function buildReports(project, performance = {}) {
  const offline = performance.offlineConversionEvidence ? verifyOfflineEvidence(performance.offlineConversionEvidence) : null;
  if (offline && !project.measurement.counterIds.includes(offline.counterId)) throw new Error('Отчёт: офлайн-свидетельство относится к другому счётчику');
  const supplied = performance.campaigns ?? [];
  if (!Array.isArray(supplied)) throw new Error('Отчёт: campaigns должен быть массивом');
  const context = { period: performance.period ?? null, source: performance.source ?? null, attribution: performance.attribution ?? null, conversionLagDays: performance.conversionLagDays ?? null, asOf: performance.asOf ?? null };
  if (supplied.length) {
    const validDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
    if (!validDate(context.period?.from) || !validDate(context.period?.to) || context.period.from > context.period.to || !validDate(context.asOf) || context.asOf < context.period.to || typeof context.source !== 'string' || !context.source.trim() || typeof context.attribution !== 'string' || !context.attribution.trim() || !Number.isInteger(context.conversionLagDays) || context.conversionLagDays < 0) throw new Error('Отчёт: нужны period.from/to, source, attribution, conversionLagDays и asOf');
  }
  const seen = new Set();
  for (const row of supplied) {
    if (!project.campaigns.some((c) => c.key === row.key) || seen.has(row.key)) throw new Error('Отчёт: неизвестная или повторная кампания');
    seen.add(row.key);
  }
  const economics = calculateEconomics(project);
  const rows = project.campaigns.map((campaign) => {
    const stats = supplied.find((item) => item.key === campaign.key) ?? {};
    const row = { key: campaign.key, directionKeys: campaign.directionKeys };
    for (const key of ['spend', 'rawLeads', 'validLeads', 'qualifiedLeads', 'sales', 'revenue', 'margin', 'sourceCompleteness']) row[key] = metric(stats, key);
    if (row.sourceCompleteness > 100) throw new Error('Отчёт: sourceCompleteness выше 100%');
    row.cpl = divide(row.spend, row.rawLeads);
    row.cpql = divide(row.spend, row.qualifiedLeads);
    row.cac = divide(row.spend, row.sales);
    row.roas = divide(row.revenue, row.spend, 100);
    row.romi = divide(row.margin == null || row.spend == null ? null : row.margin - row.spend, row.spend, 100);
    const goal = project.measurement.goals.find((g) => g.id === campaign.strategy.goalId);
    row.goalStage = goal?.businessStage ?? 'lead';
    const limits = economics.directions.filter((d) => campaign.directionKeys.includes(d.key)).map((d) => d.maxCPAByStage?.[row.goalStage]);
    row.maxCPA = limits.length && limits.every((v) => v != null) ? Math.min(...limits) : null;
    row.actualCPA = ({ lead: row.cpl, qualified_lead: row.cpql, sale: row.cac })[row.goalStage];
    row.overLimit = row.actualCPA == null || row.maxCPA == null ? null : row.actualCPA > row.maxCPA;
    return row;
  });
  const immature = supplied.length && Date.parse(context.asOf) - Date.parse(context.period.to) < context.conversionLagDays * 86400000;
  const metadata = context.period ? `Период: ${context.period.from} — ${context.period.to}. Источник: ${context.source}. Атрибуция: ${context.attribution}. Данные на ${context.asOf}; лаг продаж: ${context.conversionLagDays} дн.` : 'Статистика не получена: период, источник и атрибуция неизвестны.';
  const internal = [
    `# Внутренний отчёт: ${project.project.name}`, '', metadata,
    ...(immature ? ['Период ещё не дозрел с учётом лага продаж; итоговую эффективность оценивать рано.'] : []), '',
    '| Кампания | Расход | Лиды | Квалифицированные | Продажи | CPL | CPQL | CAC | ROAS | ROMI | Цель | Предел CPA |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|',
    ...rows.map((r) => `| ${r.key} | ${shown(r.spend, ' ₽')} | ${shown(r.rawLeads)} | ${shown(r.qualifiedLeads)} | ${shown(r.sales)} | ${shown(r.cpl, ' ₽')} | ${shown(r.cpql, ' ₽')} | ${shown(r.cac, ' ₽')} | ${shown(r.roas, '%')} | ${shown(r.romi, '%')} | ${r.goalStage} | ${shown(r.maxCPA, ' ₽')} |`), '',
    ...rows.map((r) => `- ${r.key}: источник заполнен у ${shown(r.sourceCompleteness, '%')} обращений; сравнение CPA: ${r.overLimit == null ? 'нет данных' : r.overLimit ? 'выше предела' : 'в пределах'}.`),
    '- Суммы по нескольким направлениям внутри кампании не распределяются без данных CRM.',
    offline ? `- Офлайн-конверсии: ${offline.status}; событий ${offline.events}, привязано ${offline.matched}, не привязано ${offline.unmatched}, ожидают ${offline.pending}. Проверена согласованность переданных свидетельств; привязка не доказывает использование цели стратегией.` : '- Офлайн-конверсии: проверяемые свидетельства не предоставлены; одиночный флаг загрузки не подтверждает обработку и привязку.',
  ].join('\n');
  const spend = sumKnown(rows, 'spend');
  const leads = sumKnown(rows, 'rawLeads');
  const client = [
    `# Результат рекламы: ${project.project.name}`, '', metadata, '',
    `Расход: **${shown(spend, ' ₽')}**. Заявок: **${shown(leads)}**, квалифицированных: **${shown(sumKnown(rows, 'qualifiedLeads'))}**, продаж: **${shown(sumKnown(rows, 'sales'))}**.`,
    `Средняя цена заявки: **${shown(divide(spend, leads), ' ₽')}**.`,
    ...(immature ? ['Вывод о продажах предварительный: учитываем задержку конверсий.'] : []), '',
    supplied.length ? 'Следующий шаг: сопоставить качество обращений и стоимость выбранной бизнес-цели с экономическим пределом.' : 'Следующий шаг: получить статистику Директа и данные CRM за согласованный период.',
  ].join('\n');
  return { internal, client, rows, context: { ...context, immature: Boolean(immature), offlineConversions: offline } };
}
