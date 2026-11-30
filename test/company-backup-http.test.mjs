import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { link, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCompanyBackupAccess } from '../src/company-backup-access.mjs';
import { openCompanyBackupStore } from '../src/company-cloud-backup.mjs';
import { createCompanyBackup, newCompanyDevice } from '../src/company-device.mjs';
import { createHttpServer, openStore } from '../src/platform.mjs';

const digest = token => createHash('sha256').update(token).digest('hex');

test('loopback company deposit authenticates by role and workspace before processing the body', async t => {
  const store = openStore();
  const vault = openCompanyBackupStore(':memory:', { key: randomBytes(32) });
  const writer = randomBytes(32).toString('base64url');
  const reader = randomBytes(32).toString('base64url');
  const id = 'synthetic-company';
  const access = createCompanyBackupAccess(vault, [
    { tenantId: 'local-test-tenant', companyId: id, role: 'writer', tokenHash: digest(writer) },
    { tenantId: 'local-test-tenant', companyId: id, role: 'reader', tokenHash: digest(reader) },
  ]);
  const server = createHttpServer({ store, companyBackupAccess: access });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    try { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    finally { vault.close(); store.close(); }
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (action, token, body, { companyId = id, source = origin } = {}) => {
    const response = await fetch(origin + '/v1/company-backups/' + companyId + '/' + action, { method: 'POST',
      headers: { Origin: source, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body) });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, result: await response.json() };
  };
  const backup = createCompanyBackup(newCompanyDevice({ id, name: '合成公司密封备份', profile: { startDate: '2026-10-01' } }));
  assert.equal((await call('list', writer, {}, { source: 'http://not-same.test' })).status, 403);
  assert.equal((await call('list', writer, 'invalid-json', { companyId: 'another-company' })).status, 401);
  assert.equal((await call('save', reader, 'invalid-json')).status, 403);
  assert.deepEqual((await call('list', reader, {})).result, []);

  const saved = await call('save', writer, { expectedVersion: 0, backup });
  assert.equal(saved.status, 201);
  assert.equal(saved.result.version, 1);
  assert.equal(Object.hasOwn(saved.result, 'backup'), false);
  const stale = await call('save', writer, { expectedVersion: 0, backup });
  assert.equal(stale.status, 409);
  assert.equal(stale.result.error.currentVersion, 1);
  const restored = await call('restore', reader, { version: 1 });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.result.backup.snapshot, backup.snapshot);
  assert.equal((await call('restore', reader, { version: 1, tenantId: 'another-tenant' })).status, 400);
});

test('server refuses a company vault path that aliases the personal database file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-backing-alias-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const personal = join(directory, 'personal.sqlite');
  const vaultAlias = join(directory, 'company.sqlite');
  openStore(personal).close();
  await link(personal, vaultAlias);

  const boot = spawnSync(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    encoding: 'utf8', timeout: 5_000, env: {
      ...process.env, LEDGER_DB: personal, LEDGER_HOST: '127.0.0.1', LEDGER_PORT: '0', LEDGER_COMPANY_BACKUP_HTTP: '1',
      LEDGER_COMPANY_BACKUP_DB: vaultAlias, LEDGER_COMPANY_BACKUP_KEY: randomBytes(32).toString('base64url'),
      LEDGER_COMPANY_BACKUP_ACCESS: JSON.stringify([{ tenantId: 'synthetic-test-tenant', companyId: 'synthetic-company',
        role: 'writer', tokenHash: digest(randomBytes(32).toString('base64url')) }]),
    },
  });
  assert.equal(boot.status, 1, boot.error?.message);
  assert.match(boot.stderr, /请配置独立的公司备份数据库文件/);
  assert.equal(boot.stdout, '');
});
