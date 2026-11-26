import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function physicalCopy(context) {
  const temporary = mkdtempSync(join(tmpdir(), 'yd-cli-'));
  context.after(() => rmSync(temporary, { recursive: true, force: true }));
  const copy = join(temporary, 'Директ пробел % #', 'skill');
  cpSync(source, copy, {
    recursive: true,
    filter: (path) => !path.split(sep).includes('node_modules'),
  });
  assert.equal(existsSync(join(copy, 'node_modules')), false);
  const installed = spawnSync('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: copy,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}` },
  });
  assert.equal(installed.status, 0, `${installed.error ?? ''}\n${installed.stdout}\n${installed.stderr}`);
  return copy;
}

function cli(copy, ...args) {
  return spawnSync(process.execPath, [join(copy, 'scripts/yd.mjs'), ...args], {
    cwd: copy, encoding: 'utf8',
  });
}

test('прямой CLI из физического Unicode/space/%/# пути читает свою схему', (context) => {
  const copy = physicalCopy(context);
  const preflight = cli(copy, 'preflight');
  assert.equal(preflight.status, 0, preflight.stdout + preflight.stderr);
  const validation = cli(copy, 'validate', join(copy, 'tests/fixtures/project-v2.json'), '--content-only', '--json');
  assert.equal(validation.status, 0, validation.stdout + validation.stderr);
  assert.equal(JSON.parse(validation.stdout).ok, true);
  const moduleUrl = pathToFileURL(join(copy, 'scripts/lib/core.mjs')).href;
  const directory = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { SKILL_DIR } from ${JSON.stringify(moduleUrl)}; process.stdout.write(SKILL_DIR);`],
  { cwd: copy, encoding: 'utf8' });
  assert.equal(directory.status, 0, directory.stderr);
  assert.equal(realpathSync(directory.stdout), realpathSync(copy));
});

test('отсутствующая схема физической копии вызывает FAIL без старого оригинала', (context) => {
  const copy = physicalCopy(context);
  unlinkSync(join(copy, 'contracts/project-v2.schema.json'));
  const result = cli(copy, 'validate', join(copy, 'tests/fixtures/project-v2.json'), '--content-only');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ENOENT/);
  assert.ok(result.stderr.includes(join(copy, 'contracts/project-v2.schema.json')));
});
