import { createHash, timingSafeEqual } from 'node:crypto';
import { CompanyBackupError } from './company-cloud-backup.mjs';

export const MAX_COMPANY_BACKUP_GRANTS = 100;

const scopeId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const tokenPattern = /^[A-Za-z0-9_-]{43,86}$/u;
const requestFields = ['companyId', 'token', 'action'];
const grantFields = ['tenantId', 'companyId', 'role', 'tokenHash'];
const bodyFields = { list: ['limit'], save: ['expectedVersion', 'backup'], restore: ['version'] };
const storeErrors = {
  company_backup_invalid: [400, '公司备份请求或内容无效。'],
  company_backup_missing: [404, '未找到指定的公司备份。'],
  company_backup_version_conflict: [409, '公司备份版本已变化，请先核对最新版本。'],
  company_backup_integrity: [500, '公司备份完整性校验失败。'],
};

export class CompanyBackupAccessError extends Error {
  constructor(status, code, message, currentVersion) {
    super(message);
    this.name = 'CompanyBackupAccessError';
    this.status = status;
    this.code = code;
    if (currentVersion !== undefined) this.currentVersion = currentVersion;
  }
}

function record(value, allowedKeys) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).every(key => allowedKeys.includes(key) &&
    descriptors[key].enumerable && Object.hasOwn(descriptors[key], 'value'));
}

function validId(value) {
  return typeof value === 'string' && scopeId.test(value);
}

function configError() {
  return new CompanyBackupAccessError(500, 'company_backup_access_config', '公司备份授权配置无效。');
}

function requestError() {
  return new CompanyBackupAccessError(400, 'company_backup_invalid', '公司备份请求格式无效。');
}

function readGrants(configuredGrants) {
  if (!Array.isArray(configuredGrants) || configuredGrants.length > MAX_COMPANY_BACKUP_GRANTS) throw configError();
  const grants = [];
  const hashes = new Set();
  for (const input of configuredGrants) {
    if (!record(input, grantFields) || !grantFields.every(key => Object.hasOwn(input, key))) throw configError();
    const { tenantId, companyId, role, tokenHash } = input;
    if (!validId(tenantId) || !validId(companyId) || !['reader', 'writer'].includes(role) ||
      typeof tokenHash !== 'string' || !digestPattern.test(tokenHash) || hashes.has(tokenHash)) throw configError();
    hashes.add(tokenHash);
    grants.push({ tenantId, companyId, role, digest: Buffer.from(tokenHash, 'hex') });
  }
  return grants;
}

function hashBearer(token) {
  if (typeof token !== 'string' || !tokenPattern.test(token)) return null;
  const raw = Buffer.from(token, 'base64url');
  const valid = raw.length >= 32 && raw.length <= 64 && raw.toString('base64url') === token;
  raw.fill(0);
  return valid ? createHash('sha256').update(token, 'utf8').digest() : null;
}

function checkBody(action, body) {
  if (!record(body, bodyFields[action])) throw requestError();
  const own = key => Object.hasOwn(body, key);
  const int = (value, minimum) => Number.isSafeInteger(value) && value >= minimum;
  if (action === 'list' && own('limit') && (!int(body.limit, 1) || body.limit > 100)) throw requestError();
  if (action === 'restore' && own('version') && !int(body.version, 1)) throw requestError();
  if (action === 'save' && (!own('expectedVersion') || !int(body.expectedVersion, 0) || !own('backup') ||
    !body.backup || ![Object.prototype, null].includes(Object.getPrototypeOf(body.backup)))) throw requestError();
}

function redactStoreError(error) {
  if (error instanceof CompanyBackupError && Object.hasOwn(storeErrors, error.code)) {
    const [status, message] = storeErrors[error.code];
    const version = error.code === 'company_backup_version_conflict' && Number.isSafeInteger(error.currentVersion)
      && error.currentVersion >= 0 ? error.currentVersion : undefined;
    return new CompanyBackupAccessError(status, error.code, message, version);
  }
  return new CompanyBackupAccessError(503, 'company_backup_unavailable', '公司备份服务暂不可用。');
}

export function createCompanyBackupAccess(store, configuredGrants = []) {
  const grants = readGrants(configuredGrants);
  const enabled = grants.length > 0;
  if (enabled && !['list', 'save', 'restore'].every(action => typeof store?.[action] === 'function')) throw configError();

  function scopedGrant(input) {
    if (!enabled) throw new CompanyBackupAccessError(404, 'company_backup_access_disabled', '公司备份授权接口未启用。');
    const { companyId, action } = input;
    if (!Object.hasOwn(input, 'companyId') || !validId(companyId) || !Object.hasOwn(input, 'action') ||
      typeof action !== 'string' || !Object.hasOwn(bodyFields, action)) throw requestError();
    const digest = hashBearer(Object.hasOwn(input, 'token') ? input.token : undefined);
    let matched;
    if (digest) {
      for (const grant of grants) {
        if (timingSafeEqual(digest, grant.digest) && grant.companyId === companyId) matched = grant;
      }
    }
    if (!matched) throw new CompanyBackupAccessError(401, 'company_backup_invalid_token', '公司备份令牌无效。');
    if (action === 'save' && matched.role !== 'writer') {
      throw new CompanyBackupAccessError(403, 'company_backup_insufficient_scope', '此令牌没有写入公司备份的权限。');
    }
    return matched;
  }

  return Object.freeze({ enabled,
    authorize(input) {
      if (!record(input, requestFields)) throw requestError();
      scopedGrant(input);
      return true;
    },
    run(input) {
      if (!record(input, [...requestFields, 'body'])) throw requestError();
      const { tenantId, companyId } = scopedGrant(input);
      const { action } = input;
      const body = Object.hasOwn(input, 'body') ? input.body : {};
      checkBody(action, body);
      try {
        return store[action]({ ...body, tenantId, companyId });
      } catch (error) {
        throw redactStoreError(error);
      }
    },
  });
}
