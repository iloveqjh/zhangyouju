import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { CompanyBackupAccessError, createCompanyBackupAccess, MAX_COMPANY_BACKUP_GRANTS } from '../src/company-backup-access.mjs';
import { CompanyBackupError, openCompanyBackupStore } from '../src/company-cloud-backup.mjs';
import { createCompanyBackup, newCompanyDevice } from '../src/company-device.mjs';

const bearer = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const grant = (tenantId, companyId, role, token) => ({ tenantId, companyId, role, tokenHash: hash(token) });

function companyBackup(companyId, name = '合成公司账本') {
  return createCompanyBackup(newCompanyDevice({ id: companyId, name, profile: { startDate: '2026-12-01', demo: true } }));
}

function vault(t) {
  const store = openCompanyBackupStore(':memory:', { key: Buffer.alloc(32, 17) });
  t.after(() => store.close());
  return store;
}

test('a digest binds one company and one tenant while writers preserve version CAS', t => {
  const store = vault(t);
  const writer = bearer();
  const otherCompany = bearer();
  const otherTenantSameCompany = bearer();
  const access = createCompanyBackupAccess(store, [
    grant('tenant-one', 'company-one', 'writer', writer),
    grant('tenant-one', 'company-two', 'writer', otherCompany),
    grant('tenant-two', 'company-one', 'writer', otherTenantSameCompany),
  ]);
  assert.equal(access.enabled, true);
  assert.equal(access.authorize({ companyId: 'company-one', token: writer, action: 'save' }), true);
  assert.deepEqual(access.run({ companyId: 'company-one', token: writer, action: 'list' }), []);
  const backup = companyBackup('company-one', '总公司');
  const saved = access.run({ companyId: 'company-one', token: writer, action: 'save', body: { expectedVersion: 0, backup } });
  assert.deepEqual(saved, { companyId: 'company-one', version: 1, savedAt: saved.savedAt });
  assert.throws(() => access.run({ companyId: 'company-one', token: writer, action: 'save', body: { expectedVersion: 0, backup } }),
    { status: 409, code: 'company_backup_version_conflict', currentVersion: 1 });
  const next = companyBackup('company-one', '第二次快照');
  const second = access.run({ companyId: 'company-one', token: writer, action: 'save', body: { expectedVersion: 1, backup: next } });
  assert.deepEqual(access.run({ companyId: 'company-one', token: writer, action: 'list', body: { limit: 1 } }), [second]);
  assert.deepEqual(access.run({ companyId: 'company-one', token: writer, action: 'restore', body: { version: 1 } }).backup, backup);
  assert.deepEqual(access.run({ companyId: 'company-one', token: writer, action: 'restore' }).backup, next);

  assert.throws(() => access.run({ companyId: 'company-two', token: writer, action: 'list' }),
    { status: 401, code: 'company_backup_invalid_token' });
  assert.throws(() => access.authorize({ companyId: 'company-one', token: otherCompany, action: 'restore' }),
    { status: 401, code: 'company_backup_invalid_token' });
  assert.deepEqual(access.run({ companyId: 'company-two', token: otherCompany, action: 'list' }), []);
  assert.deepEqual(access.run({ companyId: 'company-one', token: otherTenantSameCompany, action: 'list' }), []);
  assert.throws(() => access.run({ companyId: 'company-one', token: otherTenantSameCompany, action: 'restore' }),
    { status: 404, code: 'company_backup_missing' });
  const other = companyBackup('company-one', '独立租户');
  access.run({ companyId: 'company-one', token: otherTenantSameCompany, action: 'save', body: { expectedVersion: 0, backup: other } });
  assert.deepEqual(access.run({ companyId: 'company-one', token: otherTenantSameCompany, action: 'restore' }).backup, other);
  assert.deepEqual(access.run({ companyId: 'company-one', token: writer, action: 'restore' }).backup, next);
});

test('readers can list and restore but cannot write; version and company are validated inside the vault', t => {
  const store = vault(t);
  const reader = bearer();
  const writer = bearer();
  const access = createCompanyBackupAccess(store, [grant('tenant', 'company', 'reader', reader), grant('tenant', 'company', 'writer', writer)]);
  const backup = companyBackup('company');
  assert.throws(() => access.authorize({ companyId: 'company', token: reader, action: 'save' }),
    { status: 403, code: 'company_backup_insufficient_scope' });
  assert.throws(() => access.run({ companyId: 'company', token: reader, action: 'save', body: { expectedVersion: 0, backup } }),
    { status: 403, code: 'company_backup_insufficient_scope' });
  assert.throws(() => access.run({ companyId: 'company', token: writer, action: 'save', body: { expectedVersion: 0, backup: companyBackup('other') } }),
    { status: 400, code: 'company_backup_invalid' });
  const saved = access.run({ companyId: 'company', token: writer, action: 'save', body: { expectedVersion: 0, backup } });
  assert.deepEqual(access.run({ companyId: 'company', token: reader, action: 'list' }), [saved]);
  assert.deepEqual(access.run({ companyId: 'company', token: reader, action: 'restore' }).backup, backup);
});

test('unrecognized request and body fields cannot override the credential scope', t => {
  const store = vault(t);
  const token = bearer();
  const access = createCompanyBackupAccess(store, [grant('tenant', 'company', 'writer', token)]);
  const request = { companyId: 'company', token, action: 'list' };
  const reject = override => assert.throws(() => access.run({ ...request, ...override }), { status: 400, code: 'company_backup_invalid' });
  reject({ tenantId: 'other' });
  reject({ body: { tenantId: 'other' } });
  reject({ body: { companyId: 'other' } });
  reject({ action: 'constructor' });
  reject({ companyId: 'an/invalid/path' });
  reject({ body: { limit: 101 } });
  reject({ body: { limit: '1' } });
  reject({ body: JSON.parse('{"__proto__":{"tenantId":"other"}}') });
  reject({ body: { [Symbol('tenant')]: 'other' } });
  reject({ action: 'save', body: { expectedVersion: 0 } });
  reject({ action: 'save', body: { expectedVersion: -1, backup: companyBackup('company') } });
  reject({ action: 'restore', body: { version: 0 } });
  reject({ action: 'restore', body: null });

  for (const wrong of [bearer(), 'short', `${token}=`, undefined]) {
    assert.throws(() => access.authorize({ ...request, token: wrong }), { status: 401, code: 'company_backup_invalid_token' });
  }
  let read = false;
  const getter = Object.defineProperty({}, 'limit', { enumerable: true, get() { read = true; return 20; } });
  reject({ body: getter });
  assert.equal(read, false);
});

test('the vault route is opt-in and configuration rejects plaintext, invalid or reused digests', t => {
  const store = vault(t);
  const disabled = createCompanyBackupAccess();
  assert.equal(disabled.enabled, false);
  assert.throws(() => disabled.authorize({ companyId: 'company', token: bearer(), action: 'list' }),
    { status: 404, code: 'company_backup_access_disabled' });

  const token = bearer();
  const valid = grant('tenant', 'company', 'reader', token);
  for (const invalid of [null, {}, Array(MAX_COMPANY_BACKUP_GRANTS + 1).fill(valid), [null],
    [valid, { ...valid, companyId: 'other' }], [{ ...valid, tokenHash: token }], [{ ...valid, token }],
    [{ ...valid, role: 'owner' }], [{ ...valid, tokenHash: 'A'.repeat(64) }], [{ ...valid, companyId: 'private/path' }]]) {
    assert.throws(() => createCompanyBackupAccess(store, invalid), error => error instanceof CompanyBackupAccessError
      && error.status === 500 && error.code === 'company_backup_access_config' && !error.message.includes(token)
      && !error.message.includes(valid.tokenHash));
  }
  assert.throws(() => createCompanyBackupAccess(null, [valid]), { code: 'company_backup_access_config' });
});

test('vault failures expose a fixed public error and only numeric version conflict metadata', () => {
  const token = bearer();
  const secret = 'PRIVATE-VAULT-PATH-AND-KEY';
  let nextError = new Error(secret);
  const fail = () => { throw nextError; };
  const access = createCompanyBackupAccess({ list: fail, save: fail, restore: fail }, [grant('tenant', 'company', 'writer', token)]);
  const request = { companyId: 'company', token, action: 'list' };
  assert.throws(() => access.run(request), error => error instanceof CompanyBackupAccessError
    && error.status === 503 && error.code === 'company_backup_unavailable' && !error.message.includes(secret));
  nextError = new CompanyBackupError('company_backup_integrity', secret);
  assert.throws(() => access.run(request), error => error.status === 500 && error.code === 'company_backup_integrity'
    && !error.message.includes(secret) && !error.cause);
  nextError = new CompanyBackupError('company_backup_version_conflict', secret, { currentVersion: 42 });
  assert.throws(() => access.run(request), { status: 409, code: 'company_backup_version_conflict', currentVersion: 42 });
  nextError = new CompanyBackupError('company_backup_version_conflict', secret, { currentVersion: secret });
  assert.throws(() => access.run(request), error => error.status === 409 && !Object.hasOwn(error, 'currentVersion')
    && !error.message.includes(secret));
});
