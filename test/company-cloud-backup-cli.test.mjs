import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_COMPANY_BACKUP_BYTES } from '../src/company-cloud-backup.mjs';
import { createCompanyBackup, newCompanyDevice } from '../src/company-device.mjs';

const script = fileURLToPath(new URL('../scripts/company-backup.mjs', import.meta.url));
const testKey = Buffer.alloc(32, 17).toString('base64url');
const incorrectKey = Buffer.alloc(32, 27).toString('base64url');

function sandbox(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-company-vault-cli-'));
  t.after(() => {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  });
  return directory;
}

function invoke(args, { input, key = testKey } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, LEDGER_COMPANY_BACKUP_KEY: key },
    encoding: 'utf8', input, maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  return result;
}

function scopes(path, tenant = 'operator-verified') {
  return ['--db', join(path, 'vault.sqlite'), '--tenant', tenant, '--company', 'company-synthetic'];
}

function payload(name) {
  return createCompanyBackup(newCompanyDevice({ id: 'company-synthetic', name, profile: { startDate: '2026-10-01', demo: true } }));
}

test('operator saves file and stdin backups, lists revisions, and explicitly restores to a new file or stdout', t => {
  const directory = sandbox(t);
  const common = scopes(directory);
  const fromFile = payload('合成公司不应打印至保存日志');
  const fromStdin = payload('合成公司的第二份备份');
  const source = join(directory, '合成资料.json');
  const target = join(directory, '恢复资料.json');
  writeFileSync(source, JSON.stringify(fromFile), 'utf8');

  const first = invoke(['save', ...common, '--expected-version', '0', '-i', source]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).version, 1);
  assert.equal(first.stdout.includes(fromFile.snapshot.name), false);
  const second = invoke(['save', ...common, '--expected-version', '1', '--stdin'], { input: JSON.stringify(fromStdin) });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).version, 2);
  const stale = invoke(['save', ...common, '--expected-version', '1', '--stdin'], { input: JSON.stringify(fromStdin) });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /company_backup_version_conflict.*2/);
  assert.equal(stale.stdout, '');

  const listed = invoke(['list', ...common]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).map(row => row.version), [2, 1]);
  assert.equal(listed.stdout.includes(fromStdin.snapshot.name), false);
  const missingTarget = invoke(['restore', ...common]);
  assert.equal(missingTarget.status, 1);
  assert.equal(missingTarget.stdout, '');
  assert.match(missingTarget.stderr, /company_backup_usage/);

  const restored = invoke(['restore', ...common, '--version', '1', '-o', target]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).version, 1);
  assert.equal(restored.stdout.includes(fromFile.snapshot.name), false);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), fromFile);
  const existing = invoke(['restore', ...common, '-o', target]);
  assert.equal(existing.status, 1);
  assert.match(existing.stderr, /company_backup_output.*已存在/);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), fromFile);
  const stdout = invoke(['restore', ...common, '--stdout']);
  assert.equal(stdout.status, 0, stdout.stderr);
  assert.deepEqual(JSON.parse(stdout.stdout), fromStdin);
});

test('CLI refuses incompatible options, wrong tenant or key, and oversized or non-UTF-8 input without echoing it', t => {
  const directory = sandbox(t);
  const common = scopes(directory);
  const backup = payload('敏感内容只写入加密备份');
  const dbPath = common[1];
  const tooLarge = join(directory, 'large.json');
  const fixture = openSync(tooLarge, 'wx');
  try {
    ftruncateSync(fixture, MAX_COMPANY_BACKUP_BYTES + 1);
  } finally {
    closeSync(fixture);
  }
  const oversized = invoke(['save', ...common, '--expected-version', '0', '-i', tooLarge]);
  assert.equal(oversized.status, 1);
  assert.match(oversized.stderr, /company_backup_input/);
  assert.equal(existsSync(dbPath), false);
  const invalid = invoke(['save', ...common, '--expected-version', '0', '--stdin'], { input: Buffer.from([0xff, 0xfe, 0x00]) });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /company_backup_input/);
  assert.equal(existsSync(dbPath), false);
  const suspiciousArgument = invoke(['save', ...common, '--expected-version', '0', '--stdin', `--key=${testKey}`]);
  assert.equal(suspiciousArgument.status, 1);
  assert.equal(suspiciousArgument.stderr.includes(testKey), false);
  assert.equal(existsSync(dbPath), false);

  const saved = invoke(['save', ...common, '--expected-version', '0', '--stdin'], { input: JSON.stringify(backup) });
  assert.equal(saved.status, 0, saved.stderr);
  const wrongTenant = invoke(['restore', ...scopes(directory, 'unrelated-tenant'), '--stdout']);
  assert.equal(wrongTenant.status, 1);
  assert.match(wrongTenant.stderr, /company_backup_missing/);
  assert.equal(wrongTenant.stdout, '');
  const wrongKey = invoke(['restore', ...common, '--stdout'], { key: incorrectKey });
  assert.equal(wrongKey.status, 1);
  assert.match(wrongKey.stderr, /company_backup_integrity/);
  assert.equal(wrongKey.stderr.includes(incorrectKey), false);
  assert.equal(wrongKey.stdout, '');
  const duplicateOutputs = invoke(['restore', ...common, '--stdout', '-o', join(directory, 'unwanted.json')]);
  assert.equal(duplicateOutputs.status, 1);
  assert.equal(duplicateOutputs.stdout, '');
  assert.equal(existsSync(join(directory, 'unwanted.json')), false);
});
