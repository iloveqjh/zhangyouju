import { createCipheriv, createDecipheriv, createSecretKey, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createCompanyBackup, readCompanyBackup } from './company-device.mjs';

export const MAX_COMPANY_BACKUP_BYTES = 16 * 1024 * 1024;

const algorithm = 'aes-256-gcm';
const nonceLength = 12;
const tagLength = 16;
const scopeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const vaultMarker = Buffer.from('ledger-company-vault-v1', 'utf8');
const markerContext = Buffer.from('ledger-company-vault-key-check-v1', 'utf8');

export class CompanyBackupError extends Error {
  constructor(code, message, { currentVersion } = {}) {
    super(message);
    this.name = 'CompanyBackupError';
    this.code = code;
    if (currentVersion !== undefined) this.currentVersion = currentVersion;
  }
}

function readKey(value) {
  const encoded = typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
  const bytes = encoded ? Buffer.from(value, 'base64url') : value instanceof Uint8Array ? Buffer.from(value) : null;
  try {
    if (bytes?.length !== 32 || (encoded && bytes.toString('base64url') !== value)) {
      throw new CompanyBackupError('company_backup_config', '公司备份需要 32 字节的备份密钥。');
    }
    return createSecretKey(bytes);
  } finally {
    bytes?.fill(0);
  }
}

function checkScope(tenantId, companyId) {
  if (typeof tenantId !== 'string' || typeof companyId !== 'string' || !scopeId.test(tenantId) || !scopeId.test(companyId)) {
    throw new CompanyBackupError('company_backup_invalid', '公司备份的租户或账本标识无效。');
  }
}

function checkVersion(version, minimum) {
  if (!Number.isSafeInteger(version) || version < minimum) {
    throw new CompanyBackupError('company_backup_invalid', '请指定有效的备份版本。');
  }
}

function versionContext(tenantId, companyId, version, savedAt) {
  return Buffer.from(JSON.stringify(['ledger-company-backup-v1', tenantId, companyId, version, savedAt]), 'utf8');
}

function seal(key, context, plaintext) {
  const nonce = randomBytes(nonceLength);
  const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagLength });
  cipher.setAAD(context);
  const payload = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { nonce, tag: cipher.getAuthTag(), payload };
}

function unseal(key, context, { nonce, tag, payload }) {
  try {
    const cipher = createDecipheriv(algorithm, key, nonce, { authTagLength: tagLength });
    cipher.setAAD(context);
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(payload), cipher.final()]);
  } catch {
    throw new CompanyBackupError('company_backup_integrity', '公司备份的密钥或完整性校验失败。');
  }
}

function enforceSize(payload) {
  if (typeof payload !== 'string' || Buffer.byteLength(payload, 'utf8') > MAX_COMPANY_BACKUP_BYTES) {
    throw new CompanyBackupError('company_backup_invalid', '公司备份超过大小上限或格式无效。');
  }
}

function normalizeBackup(backup, companyId, savedAt) {
  try {
    const serialized = JSON.stringify(backup);
    enforceSize(serialized);
    const parsed = JSON.parse(serialized);
    if (parsed?.snapshot?.id !== companyId) {
      throw new CompanyBackupError('company_backup_invalid', '备份的账本标识与指定公司不一致。');
    }
    const restored = readCompanyBackup(parsed, companyId);
    const exportedAt = parsed.exportedAt ?? savedAt;
    if (typeof exportedAt !== 'string' || new Date(exportedAt).toISOString() !== exportedAt) {
      throw new CompanyBackupError('company_backup_invalid', '备份导出时间格式无效。');
    }
    return { ...createCompanyBackup(restored), exportedAt };
  } catch (error) {
    if (error instanceof CompanyBackupError) throw error;
    throw new CompanyBackupError('company_backup_invalid', '公司备份的内容或操作记录无效。');
  }
}

function immediate(database, work) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function verifyMarker(database, key, { initialize }) {
  const marker = database.prepare('SELECT nonce, tag, payload FROM company_backup_vault_key WHERE singleton = 1').get();
  if (marker) {
    const plaintext = unseal(key, markerContext, marker);
    if (plaintext.equals(vaultMarker)) return;
    throw new CompanyBackupError('company_backup_integrity', '公司备份的密钥或完整性校验失败。');
  }
  if (!initialize || database.prepare('SELECT 1 FROM company_backup_vault LIMIT 1').get()) {
    throw new CompanyBackupError('company_backup_integrity', '公司备份库缺少密钥校验记录。');
  }
  const { nonce, tag, payload } = seal(key, markerContext, vaultMarker);
  database.prepare('INSERT INTO company_backup_vault_key (singleton, nonce, tag, payload) VALUES (1, ?, ?, ?)').run(nonce, tag, payload);
}

// tenantId is supplied by the operator or by a caller that has already authenticated the scope.
export function openCompanyBackupStore(path = ':memory:', { key: configuredKey, readOnly = false } = {}) {
  const key = readKey(configuredKey);
  let database;
  try {
    database = new DatabaseSync(path, { timeout: 3000, readOnly });
    if (readOnly) {
      verifyMarker(database, key, { initialize: false });
    } else {
      immediate(database, () => {
        database.exec(`
          CREATE TABLE IF NOT EXISTS company_backup_vault_key (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            nonce BLOB NOT NULL CHECK (length(nonce) = ${nonceLength}),
            tag BLOB NOT NULL CHECK (length(tag) = ${tagLength}),
            payload BLOB NOT NULL CHECK (length(payload) = ${vaultMarker.length})
          ) STRICT;
          CREATE TABLE IF NOT EXISTS company_backup_vault (
            tenant_id TEXT NOT NULL,
            company_id TEXT NOT NULL,
            version INTEGER NOT NULL CHECK (version > 0),
            saved_at TEXT NOT NULL,
            nonce BLOB NOT NULL UNIQUE CHECK (length(nonce) = ${nonceLength}),
            tag BLOB NOT NULL CHECK (length(tag) = ${tagLength}),
            payload BLOB NOT NULL CHECK (length(payload) <= ${MAX_COMPANY_BACKUP_BYTES}),
            PRIMARY KEY (tenant_id, company_id, version)
          ) STRICT, WITHOUT ROWID;
        `);
        verifyMarker(database, key, { initialize: true });
      });
    }
    const latestVersion = database.prepare(`
      SELECT version FROM company_backup_vault WHERE tenant_id = ? AND company_id = ? ORDER BY version DESC LIMIT 1
    `);
    const listVersions = database.prepare(`
      SELECT company_id AS companyId, version, saved_at AS savedAt FROM company_backup_vault
      WHERE tenant_id = ? AND company_id = ? ORDER BY version DESC LIMIT ?
    `);
    const latestBackup = database.prepare(`
      SELECT version, saved_at AS savedAt, nonce, tag, payload FROM company_backup_vault
      WHERE tenant_id = ? AND company_id = ? ORDER BY version DESC LIMIT 1
    `);
    const versionBackup = database.prepare(`
      SELECT version, saved_at AS savedAt, nonce, tag, payload FROM company_backup_vault
      WHERE tenant_id = ? AND company_id = ? AND version = ?
    `);
    const insertBackup = readOnly ? null : database.prepare(`
      INSERT INTO company_backup_vault (tenant_id, company_id, version, saved_at, nonce, tag, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    return {
      close: () => database.close(),
      save({ tenantId, companyId, expectedVersion, backup }) {
        if (!insertBackup) throw new CompanyBackupError('company_backup_read_only', '公司备份库以只读方式打开。');
        checkScope(tenantId, companyId);
        checkVersion(expectedVersion, 0);
        const version = expectedVersion + 1;
        checkVersion(version, 1);
        const savedAt = new Date().toISOString();
        const serialized = JSON.stringify(normalizeBackup(backup, companyId, savedAt));
        enforceSize(serialized);
        const { nonce, tag, payload } = seal(key, versionContext(tenantId, companyId, version, savedAt), Buffer.from(serialized, 'utf8'));
        return immediate(database, () => {
          const currentVersion = latestVersion.get(tenantId, companyId)?.version ?? 0;
          if (currentVersion !== expectedVersion) {
            throw new CompanyBackupError('company_backup_version_conflict', '公司备份版本已变化，请先核对最新版本。', { currentVersion });
          }
          insertBackup.run(tenantId, companyId, version, savedAt, nonce, tag, payload);
          return { companyId, version, savedAt };
        });
      },
      list({ tenantId, companyId, limit = 20 }) {
        checkScope(tenantId, companyId);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new CompanyBackupError('company_backup_invalid', '备份列表条数上限须在 1 至 100 之间。');
        }
        return listVersions.all(tenantId, companyId, limit).map(row => ({ ...row }));
      },
      restore({ tenantId, companyId, version }) {
        checkScope(tenantId, companyId);
        if (version !== undefined) checkVersion(version, 1);
        const row = version === undefined ? latestBackup.get(tenantId, companyId) : versionBackup.get(tenantId, companyId, version);
        if (!row) throw new CompanyBackupError('company_backup_missing', '未找到指定的公司备份。');
        const context = versionContext(tenantId, companyId, row.version, row.savedAt);
        const data = unseal(key, context, row);
        try {
          const backup = normalizeBackup(JSON.parse(data.toString('utf8')), companyId, row.savedAt);
          return { companyId, version: row.version, savedAt: row.savedAt, backup };
        } catch {
          throw new CompanyBackupError('company_backup_integrity', '公司备份的内容或操作记录已损坏。');
        }
      },
    };
  } catch (error) {
    database?.close();
    if (error instanceof CompanyBackupError) throw error;
    throw new CompanyBackupError('company_backup_config', '无法打开公司备份库，请检查路径和访问设置。');
  }
}
