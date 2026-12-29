#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { applyApiPlan } from './lib/api-client.mjs';
import { buildApiPlan } from './lib/api-plan.mjs';
import { buildCommander, verifyCommanderFile } from './lib/commander.mjs';
import { calculateEconomics, creativeReviewMarkdown, formatValidation, readJson, reviewHash, SKILL_DIR, validateProject, writeJsonAtomic } from './lib/core.mjs';
import { auditLanding } from './lib/landing.mjs';
import { buildReports } from './lib/report.mjs';
import { fetchWordstat, mergeWordstat, semanticSummary } from './lib/semantics.mjs';
import { buildChangePlan, verifyChange, verifyOfflineEvidence } from './lib/operations.mjs';

import { snapshotCoverage, offerAudit } from './lib/content-audit.mjs';
import { creativePreview } from './lib/creative-preview.mjs';

function usage(exitCode = 0) {
  const text = `Яндекс Директ skill v2

Использование:
  yd init <project.json>
  yd preflight
  yd validate <project.json> [--json] [--content-only]
  yd review-hash <project.json>
  yd economics <project.json> --out <economics.json>
  yd semantics <project.json> --out <project-with-semantics.json> [--cache <dir>] [--offline] [--refresh]
  yd semantics-summary <project.json> [--out <summary.json>]
  yd creative-review <project.json> --out <creative-review.md>
  yd creative-review <project.json> --format html [--assets <images.json>] --out <preview.html>
  yd snapshot-coverage <before.json> --inventory <inventory.json> --out <snapshot.json>
  yd offer-audit <snapshot.json> --facts <facts.json> --out <audit.json>
  yd landing <project.json> --out <landing-audit.json> [--allow-private]
  yd build commander <project.json> --out <dir>
  yd build api <project.json> --out <api-plan.json>
  yd verify commander <file.xlsx> [--project <project.json> --campaign <key>]
  yd apply <api-plan.json> --env sandbox [--dry-run]
  yd apply <api-plan.json> --env production --apply --account <login> --confirm-plan <hash> --approve-write
  yd report <project.json> --out <dir> [--performance <stats.json>]
  yd change-plan <before.json> --request <request.json> --out <change-plan.json>
  yd change-verify <before.json> --plan <change-plan.json> --after <after.json> [--out <verification.json>]
  yd offline-verify <offline-evidence.json> [--out <verification.json>]
`;
  (exitCode ? console.error : console.log)(text);
  process.exit(exitCode);
}

function flag(args, name, fallback = undefined) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

function has(args, name) {
  return args.includes(name);
}

function required(value, message) {
  if (!value) throw new Error(message);
  return value;
}

function writeText(file, value) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  writeFileSync(file, value.endsWith('\n') ? value : `${value}\n`, 'utf8');
}

function skeleton() {
  const today = new Date().toISOString().slice(0, 10);
  return {
    schemaVersion: 2,
    project: { key: 'new-project', client: 'НЕ ЗАПОЛНЕНО', name: 'НЕ ЗАПОЛНЕНО', createdAt: today },
    release: { startDate: today, timeZone: 'Europe/Moscow', targetAccountLogin: 'НЕ ЗАПОЛНЕНО' },
    landing: { baseUrl: 'https://example.invalid/', allowedHosts: ['example.invalid'], testPaths: ['/'], trackingParams: 'utm_source=yandex&utm_medium=cpc&utm_campaign={campaign_id}&utm_term={keyword}&yclid={yclid}', safeSubmit: false },
    economics: { currency: 'RUB', taxBasis: 'with_tax', directions: [] },
    measurement: { counterIds: [], goals: [], attribution: 'AUTO' },
    semantics: { regionIds: [], masks: [], phrases: [] },
    campaigns: [],
  };
}

function preflight() {
  const major = Number(process.versions.node.split('.')[0]);
  const checks = [
    ['Node.js >= 20', major >= 20, process.version],
    ['project-v2 schema', existsSync(resolve(SKILL_DIR, 'contracts/project-v2.schema.json')), 'contracts/project-v2.schema.json'],
    ['write-excel-file', existsSync(resolve(SKILL_DIR, 'node_modules/write-excel-file')), 'node_modules/write-excel-file'],
    ['Ajv', existsSync(resolve(SKILL_DIR, 'node_modules/ajv')), 'node_modules/ajv'],
  ];
  checks.forEach(([name, ok, detail]) => console.log(`${ok ? '✓' : '✗'} ${name}: ${detail}`));
  if (checks.some(([, ok]) => !ok)) process.exitCode = 1;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args.shift();
  if (!command || ['-h', '--help', 'help'].includes(command)) usage();
  if (command === 'preflight') return preflight();
  if (['change-plan', 'change-verify', 'offline-verify'].includes(command)) {
    const input = readJson(required(args[0], `${command}: укажите входной JSON`));
    let result;
    if (command === 'change-plan') {
      required(flag(args, '--out'), 'change-plan: требуется --out');
      result = buildChangePlan(input, readJson(required(flag(args, '--request'), 'change-plan: требуется --request')));
    } else if (command === 'change-verify') {
      result = verifyChange(input, readJson(required(flag(args, '--plan'), 'change-verify: требуется --plan')), readJson(required(flag(args, '--after'), 'change-verify: требуется --after')));
    } else result = verifyOfflineEvidence(input);
    const out = flag(args, '--out');
    if (out) writeJsonAtomic(out, result);
    console.log(JSON.stringify(result, null, 2));
    if (result.ok === false) process.exitCode = 1;
    return;
  }
  if (command === 'init') {
    const file = required(args[0], 'init: укажите путь project.json');
    if (existsSync(file)) throw new Error(`${file}: файл уже существует`);
    writeJsonAtomic(file, skeleton());
    console.log(`Создан draft v2: ${resolve(file)}`);
    return;
  }
  if (command === 'review-hash') { console.log(reviewHash(readJson(required(args[0], 'review-hash: укажите project.json')))); return; }
  if (command === 'validate') {
    const project = readJson(required(args[0], 'validate: укажите project.json'));
    const result = validateProject(project, { requireEvidence: !has(args, '--content-only') });
    console.log(has(args, '--json') ? JSON.stringify(result, null, 2) : formatValidation(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'economics') {
    const project = readJson(required(args[0], 'economics: укажите project.json'));
    const output = required(flag(args, '--out'), 'economics: требуется --out');
    const result = calculateEconomics(project);
    writeJsonAtomic(output, result);
    console.log(`Экономика: ${resolve(output)} (${result.errors.length} ошибок, ${result.warnings.length} предупреждений)`);
    if (result.errors.length) process.exitCode = 1;
    return;
  }
  if (command === 'semantics') {
    const project = readJson(required(args[0], 'semantics: укажите project.json'));
    const output = required(flag(args, '--out'), 'semantics: требуется --out');
    const responses = [];
    for (const mask of project.semantics.masks) {
      const response = await fetchWordstat(mask.text, {
        regions: project.semantics.regionIds,
        cacheDir: flag(args, '--cache', resolve(dirname(resolve(output)), '.yd/wordstat')),
        offline: has(args, '--offline'),
        refresh: has(args, '--refresh'),
      });
      responses.push({ mask, response });
      console.log(`${response._cache ? 'кэш' : 'API'}: ${mask.text} → ${response.results.length} фраз`);
    }
    const merged = mergeWordstat(project, responses);
    writeJsonAtomic(output, merged);
    console.log(`Семантика: ${resolve(output)}; review: ${semanticSummary(merged).review.length}`);
    return;
  }
  if (command === 'semantics-summary') {
    const project = readJson(required(args[0], 'semantics-summary: укажите project.json'));
    const result = semanticSummary(project);
    const output = flag(args, '--out');
    if (output) writeJsonAtomic(output, result);
    else console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (['snapshot-coverage', 'offer-audit'].includes(command)) {
    const input = readJson(required(args[0], command + ': нужен снимок'));
    const output = required(flag(args, '--out'), command + ': требуется --out');
    const coverage = command === 'snapshot-coverage';
    const option = coverage ? '--inventory' : '--facts';
    const evidence = readJson(required(flag(args, option), command + ': требуется ' + option));
    const result = coverage ? snapshotCoverage(input, evidence) : offerAudit(input, evidence);
    writeJsonAtomic(output, result);
    console.log(resolve(output));
    return;
  }
  if (command === 'creative-review') {
    const project = readJson(required(args[0], 'creative-review: укажите project.json'));
    const output = required(flag(args, '--out'), 'creative-review: требуется --out');
    const validation = validateProject(project, { requireEvidence: false });
    if (!validation.ok) throw new Error(`creative-review запрещён: ${validation.errors.join('; ')}`);
    const format = flag(args, '--format', 'md');
    if (!['md', 'html'].includes(format)) throw Error('Нужен формат md или html');
    writeText(output, format === 'html' ? creativePreview(project, flag(args, '--assets')) : creativeReviewMarkdown(project));
    console.log(`Creative review: ${resolve(output)}`);
    return;
  }
  if (command === 'landing') {
    const project = readJson(required(args[0], 'landing: укажите project.json'));
    const output = required(flag(args, '--out'), 'landing: требуется --out');
    const result = await auditLanding(project, { allowPrivate: has(args, '--allow-private') });
    writeJsonAtomic(output, result);
    console.log(`Landing audit: ${result.ok ? 'OK' : 'FAILED'} → ${resolve(output)}`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'build') {
    const backend = args.shift();
    const file = required(args.shift(), 'build: укажите project.json');
    const project = readJson(file);
    if (backend === 'commander') {
      const outDir = required(flag(args, '--out'), 'build commander: требуется --out');
      const manifest = await buildCommander(project, outDir);
      console.log(`Commander build: ${manifest.files.length} XLSX → ${resolve(outDir)}`);
      return;
    }
    if (backend === 'api') {
      const output = required(flag(args, '--out'), 'build api: требуется --out');
      const plan = buildApiPlan(project);
      writeJsonAtomic(output, plan);
      console.log(`API plan: ${plan.operations.length} операций, hash ${plan.planHash} → ${resolve(output)}`);
      return;
    }
    throw new Error('build: backend должен быть commander или api');
  }
  if (command === 'verify') {
    const backend = args.shift();
    if (backend !== 'commander') throw new Error('verify: поддерживается commander');
    const file = required(args.shift(), 'verify commander: укажите XLSX');
    const projectPath = flag(args, '--project');
    const result = verifyCommanderFile(file, projectPath ? readJson(projectPath) : undefined, flag(args, '--campaign'));
    console.log(`Область проверки: ${result.scope}; импорт Коммандером и ручные настройки проверяются отдельно.`);
    console.log(result.ok ? 'COMMANDER FILE OK' : `COMMANDER FILE FAILED\n${result.errors.map((item) => `  ✗ ${item}`).join('\n')}`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === 'apply') {
    const planPath = required(args.shift(), 'apply: укажите api-plan.json');
    const plan = readJson(planPath);
    const result = await applyApiPlan(plan, {
      planPath,
      environment: flag(args, '--env', 'sandbox'),
      dryRun: has(args, '--dry-run'),
      apply: has(args, '--apply'),
      approveWrite: has(args, '--approve-write'),
      account: flag(args, '--account'),
      confirmPlan: flag(args, '--confirm-plan'),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === 'report') {
    const project = readJson(required(args.shift(), 'report: укажите project.json'));
    const outDir = required(flag(args, '--out'), 'report: требуется --out');
    const performancePath = flag(args, '--performance');
    const reports = buildReports(project, performancePath ? readJson(performancePath) : {});
    writeText(resolve(outDir, 'internal-report.md'), reports.internal);
    writeText(resolve(outDir, 'client-report.md'), reports.client);
    writeJsonAtomic(resolve(outDir, 'metrics.json'), { context: reports.context, rows: reports.rows });
    console.log(`Отчёты: ${resolve(outDir)}`);
    return;
  }
  usage(2);
}

main().catch((error) => {
  console.error(`ОШИБКА: ${error.message}`);
  process.exit(1);
});
