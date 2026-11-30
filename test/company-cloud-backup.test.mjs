import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCompanyBackup, appendCompanyOperations, newCompanyDevice } from '../src/company-device.mjs';
import { openCompanyBackupStore } from '../src/company-cloud-backup.mjs';
import { createBackup, newDeviceWorkspace } from '../src/local.mjs';

const testKey = Buffer.alloc(32, 23).toString('base64url');
const otherKey = Buffer.alloc(32, 42).toString('base64url');
const scope = { tenantId: 'tenant-1', companyId: 'sample-company' };

function companyBackup({ companyId = scope.companyId, name = '合成公司', amountMinor = '123456789123456789' } = {}) {
  const company = newCompanyDevice({ id: companyId, name, profile: { startDate: '2026-10-01', demo: true } });
  return createCompanyBackup(appendCompanyOperations(company, [{ id: 'opening', type: 'opening.set', data: { lines: [
    { accountId: '1002', side: 'debit', amountMinor }, { accountId: '4001', side: 'credit', amountMinor },
  ] } }]));
}

function temporaryDatabase(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-company-vault-'));
  const path = join(directory, 'company.sqlite');
  t.after(() => {
    for (const suffix of ['', '-journal', '-shm', '-wal']) rmSync(path + suffix, { force: true });
    rmdirSync(directory);
  });
  return path;
}

test('encrypted vault keeps immutable scoped versions and checks the expected version across database handles', t => {
  const path = temporaryDatabase(t);
  const first = openCompanyBackupStore(path, { key: testKey });
  const second = openCompanyBackupStore(path, { key: testKey });
  try {
    const backup = companyBackup();
    const saved = first.save({ ...scope, expectedVersion: 0, backup });
    assert.deepEqual(saved, { companyId: scope.companyId, version: 1, savedAt: saved.savedAt });
    assert.throws(() => second.save({ ...scope, expectedVersion: 0, backup }), {
      code: 'company_backup_version_conflict', currentVersion: 1,
    });
    const updated = companyBackup({ amountMinor: '999999999999999999' });
    const next = second.save({ ...scope, expectedVersion: 1, backup: updated });
    assert.equal(next.version, 2);
    assert.deepEqual(first.list({ ...scope, limit: 1 }), [next]);
    assert.deepEqual(first.restore({ ...scope, version: 1 }).backup, backup);
    assert.deepEqual(second.restore(scope).backup, updated);

    const otherScope = { ...scope, tenantId: 'tenant-2' };
    const otherBackup = companyBackup({ name: '另一个账本' });
    assert.deepEqual(first.list(otherScope), []);
    assert.throws(() => first.restore(otherScope), { code: 'company_backup_missing' });
    assert.equal(first.save({ ...otherScope, expectedVersion: 0, backup: otherBackup }).version, 1);
    assert.deepEqual(first.restore(otherScope).backup, otherBackup);
    assert.equal(first.restore(scope).backup.snapshot.name, '合成公司');
  } finally {
    second.close();
    first.close();
  }
});

test('vault validates imported company data and only persists normalized, replayable backup contents', () => {
  const store = openCompanyBackupStore(':memory:', { key: Buffer.alloc(32, 23) });
  try {
    const backup = companyBackup();
    const tampered = structuredClone(backup);
    tampered.snapshot.openingBalances[0].amountMinor = '1';
    assert.throws(() => store.save({ ...scope, expectedVersion: 0, backup: tampered }), { code: 'company_backup_invalid' });
    assert.throws(() => store.save({ ...scope, expectedVersion: 0, backup: companyBackup({ companyId: 'other-company' }) }), {
      code: 'company_backup_invalid',
    });
    assert.throws(() => store.save({ ...scope, expectedVersion: 0, backup: createBackup(newDeviceWorkspace('个人账本', scope.companyId)) }), {
      code: 'company_backup_invalid',
    });
    assert.throws(() => store.save({ ...scope, expectedVersion: -1, backup }), { code: 'company_backup_invalid' });
    assert.deepEqual(store.list(scope), []);
    const { exportedAt, voidedVatFacts, vatReviews, ...olderFormat } = backup;
    const saved = store.save({ ...scope, expectedVersion: 0, backup: { ...olderFormat, extraneous: '丢弃无关导出字段' } });
    assert.deepEqual(store.restore(scope).backup, { ...backup, exportedAt: saved.savedAt });
  } finally {
    store.close();
  }
});

test('persisted payload is encrypted using fresh nonces and requires the original key for read-only restore', t => {
  const path = temporaryDatabase(t);
  const markerName = 'UNPERSISTED-PLAINTEXT-TEST-COMPANY';
  const backup = companyBackup({ name: markerName });
  const writer = openCompanyBackupStore(path, { key: testKey });
  try {
    writer.save({ ...scope, expectedVersion: 0, backup });
    writer.save({ ...scope, expectedVersion: 1, backup });
  } finally {
    writer.close();
  }
  const disk = readFileSync(path);
  assert.equal(disk.includes(Buffer.from(markerName)), false);
  const sqlite = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = sqlite.prepare('SELECT nonce, payload FROM company_backup_vault ORDER BY version').all();
    assert.equal(rows.length, 2);
    assert.notDeepEqual(rows[0].nonce, rows[1].nonce);
    assert.notDeepEqual(rows[0].payload, rows[1].payload);
  } finally {
    sqlite.close();
  }
  assert.throws(() => openCompanyBackupStore(path, { key: otherKey }), { code: 'company_backup_integrity' });
  assert.throws(() => openCompanyBackupStore(path, { key: 'not-a-key' }), { code: 'company_backup_config' });
  const reader = openCompanyBackupStore(path, { key: testKey, readOnly: true });
  try {
    assert.deepEqual(reader.restore(scope).backup, backup);
    assert.throws(() => reader.save({ ...scope, expectedVersion: 2, backup }), { code: 'company_backup_read_only' });
  } finally {
    reader.close();
  }
});

test('authenticated restore rejects ciphertext and row metadata tampering', t => {
  const path = temporaryDatabase(t);
  const companyTwo = { ...scope, companyId: 'scope-two' };
  const writer = openCompanyBackupStore(path, { key: testKey });
  try {
    writer.save({ ...scope, expectedVersion: 0, backup: companyBackup() });
    writer.save({ ...companyTwo, expectedVersion: 0, backup: companyBackup(companyTwo) });
  } finally {
    writer.close();
  }

  const sqlite = new DatabaseSync(path);
  try {
    const { payload } = sqlite.prepare('SELECT payload FROM company_backup_vault WHERE tenant_id = ? AND company_id = ?')
      .get(companyTwo.tenantId, companyTwo.companyId);
    payload[0] ^= 1;
    sqlite.prepare('UPDATE company_backup_vault SET payload = ? WHERE tenant_id = ? AND company_id = ?')
      .run(payload, companyTwo.tenantId, companyTwo.companyId);
    sqlite.prepare('UPDATE company_backup_vault SET tenant_id = ?, version = ? WHERE tenant_id = ? AND company_id = ?')
      .run('tenant-moved', 8, scope.tenantId, scope.companyId);
  } finally {
    sqlite.close();
  }

  const reader = openCompanyBackupStore(path, { key: testKey, readOnly: true });
  try {
    assert.throws(() => reader.restore(scope), { code: 'company_backup_missing' });
    assert.throws(() => reader.restore({ ...scope, tenantId: 'tenant-moved', version: 8 }), { code: 'company_backup_integrity' });
    assert.throws(() => reader.restore(companyTwo), { code: 'company_backup_integrity' });
  } finally {
    reader.close();
  }
});
