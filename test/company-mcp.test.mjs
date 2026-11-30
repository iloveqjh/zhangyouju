import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openCompanyBackupStore } from '../src/company-cloud-backup.mjs';
import { appendCompanyOperations, createCompanyBackup, newCompanyDevice } from '../src/company-device.mjs';

const script = fileURLToPath(new URL('../scripts/company-mcp.mjs', import.meta.url));
const key = Buffer.alloc(32, 51).toString('base64url');
const scope = { tenantId: 'private-synthetic-tenant', companyId: 'private-synthetic-workspace' };
const companyName = '公司报告测试的隐藏主体';
const voucherSummary = '公司报告测试的隐藏交易摘要';
const sourceRef = 'PRIVATE-DEMO-SOURCE';
const exactRevenue = '9007199254740993123';
const newerRevenue = '9007199254740993456';

function syntheticBackup(amountMinor) {
  const record = newCompanyDevice({ id: scope.companyId, name: companyName, profile: { startDate: '2026-10-01', demo: true } });
  return createCompanyBackup(appendCompanyOperations(record, [
    { id: 'opening', type: 'opening.set', data: { lines: [
      { accountId: '1002', side: 'debit', amountMinor: '50000' }, { accountId: '4001', side: 'credit', amountMinor: '50000' },
    ] } },
    { id: 'sale', type: 'voucher.draft', data: { date: '2026-10-12', summary: voucherSummary, sourceRefs: [sourceRef], lines: [
      { accountId: '1122', side: 'debit', amountMinor }, { accountId: '5001', side: 'credit', amountMinor },
    ] } },
    { id: 'approve', type: 'voucher.approve', data: { voucherId: 'sale' } },
    { id: 'post', type: 'voucher.post', data: { voucherId: 'sale' } },
    { id: 'expense', type: 'voucher.draft', data: { date: '2026-10-15', summary: voucherSummary, lines: [
      { accountId: '5602', side: 'debit', amountMinor: '17' }, { accountId: '2202', side: 'credit', amountMinor: '17' },
    ] } },
    { id: 'expense-approve', type: 'voucher.approve', data: { voucherId: 'expense' } },
    { id: 'expense-post', type: 'voucher.post', data: { voucherId: 'expense' } },
    { id: 'statement', type: 'bank.statement', data: { accountId: '1002', period: '2026-10',
      openingMinor: '50000', closingMinor: '50000', reference: sourceRef } },
    { id: 'close', type: 'period.close', data: { period: '2026-10' } },
  ]));
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-company-mcp-'));
  const file = join(directory, 'company.sqlite');
  t.after(() => {
    for (const name of readdirSync(directory)) unlinkSync(join(directory, name));
    rmdirSync(directory);
  });
  const writer = openCompanyBackupStore(file, { key });
  try {
    writer.save({ ...scope, expectedVersion: 0, backup: syntheticBackup(exactRevenue) });
    writer.save({ ...scope, expectedVersion: 1, backup: syntheticBackup(newerRevenue) });
    writer.save({ ...scope, tenantId: 'other-scope', expectedVersion: 0, backup: syntheticBackup('700') });
  } finally {
    writer.close();
  }
  return file;
}

const initialize = {
  id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
};
const notification = { method: 'notifications/initialized' };

function query(id, args, extra = {}) {
  return { id, method: 'tools/call', params: { name: 'ledger_company_reports', arguments: args, ...extra } };
}

function invoke(file, requests, options = {}) {
  const env = { ...process.env, LEDGER_COMPANY_BACKUP_DB: file,
    LEDGER_COMPANY_TENANT_ID: scope.tenantId, LEDGER_COMPANY_WORKSPACE_ID: scope.companyId, LEDGER_COMPANY_BACKUP_KEY: key };
  delete env.LEDGER_COMPANY_BACKUP_VERSION;
  const lines = requests.map(request => typeof request === 'string' ? request : JSON.stringify({ jsonrpc: '2.0', ...request }));
  const result = spawnSync(process.execPath, [script], {
    input: lines.join('\n') + '\n', encoding: 'utf8', env: { ...env, ...options }, maxBuffer: 2 * 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  return result;
}

const responses = run => new Map(run.stdout.trim().split('\n').map(line => JSON.parse(line)).map(row => [row.id, row]));

test('company MCP negotiates stdio, exposes one aggregate tool and reads exactly the selected immutable revision', t => {
  const file = database(t);
  const before = readFileSync(file);
  const pinned = invoke(file, [{ id: 1, method: 'tools/list' }, initialize, notification, { id: 3, method: 'tools/list' },
    query(4, { period: '2026-10' }), query(5, { period: '2026-11' })], { LEDGER_COMPANY_BACKUP_VERSION: '1' });
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(pinned.stderr, '');
  const byId = responses(pinned);
  assert.equal(byId.get(1).error.code, -32000);
  assert.equal(byId.get(2).result.protocolVersion, '2025-06-18');
  const tools = byId.get(3).result.tools;
  assert.deepEqual(tools.map(tool => tool.name), ['ledger_company_reports']);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties), ['period']);
  const report = JSON.parse(byId.get(4).result.content[0].text);
  assert.deepEqual(report, {
    sourceBackupVersion: 1, period: '2026-10', currency: 'CNY', periodClosed: true, openingConfirmed: true,
    yearToDateClosed: true, yearToDateFrom: '2026-10-01', balance: {
      assetsMinor: '9007199254741043123', liabilitiesMinor: '17', equityMinor: '9007199254741043106', differenceMinor: '0', balanced: true,
    },
    monthly: { revenueMinor: exactRevenue, expenseMinor: '17', resultMinor: '9007199254740993106' },
    yearToDate: { revenueMinor: exactRevenue, expenseMinor: '17', resultMinor: '9007199254740993106' },
  });
  const openMonth = JSON.parse(byId.get(5).result.content[0].text);
  assert.equal(openMonth.periodClosed, false);
  assert.equal(openMonth.yearToDateClosed, false);
  assert.equal(openMonth.monthly.revenueMinor, '0');
  assert.equal(openMonth.yearToDate.revenueMinor, exactRevenue);
  for (const hidden of [key, companyName, voucherSummary, sourceRef, scope.companyId, scope.tenantId, '银行存款']) {
    assert.equal(pinned.stdout.includes(hidden), false);
  }

  const latest = invoke(file, [initialize, notification, query(6, { period: '2026-10' })]);
  assert.equal(latest.status, 0, latest.stderr);
  const newest = JSON.parse(responses(latest).get(6).result.content[0].text);
  assert.equal(newest.sourceBackupVersion, 2);
  assert.equal(newest.monthly.revenueMinor, newerRevenue);
  assert.deepEqual(readFileSync(file), before);
});

test('company MCP rejects caller scopes, writes, malformed periods and periods before the ledger is enabled', t => {
  const file = database(t);
  const run = invoke(file, [initialize, notification, query(3, { period: '2026-10', tenantId: 'other-scope' }),
    query(4, { period: '2026-10' }, { version: 1 }), query(5, { period: '2026-13' }), query(6, { period: '2026-09' }),
    query(7, { period: '2026-10' }, { name: 'ledger_company_write' }), { id: 8, method: 'ledger/company/save' },
    query(9, null), '{broken-json', query(10, { period: '2026-10' })]);
  assert.equal(run.status, 0, run.stderr);
  const byId = responses(run);
  for (const id of [3, 4, 5, 7, 9]) assert.equal(byId.get(id).error.code, -32602);
  assert.equal(byId.get(8).error.code, -32601);
  assert.equal(byId.get(null).error.code, -32700);
  assert.equal(byId.get(6).result.isError, true);
  assert.match(byId.get(6).result.content[0].text, /启用月份/);
  assert.equal(JSON.parse(byId.get(10).result.content[0].text).monthly.revenueMinor, newerRevenue);
  assert.equal(run.stdout.includes('other-scope'), false);
});

test('company MCP blocks unavailable or misconfigured backup scopes without emitting data', t => {
  const file = database(t);
  const otherKey = Buffer.alloc(32, 92).toString('base64url');
  for (const [options, reason] of [
    [{ LEDGER_COMPANY_BACKUP_VERSION: '99' }, 'company_backup_missing'],
    [{ LEDGER_COMPANY_BACKUP_VERSION: '1e0' }, 'company_mcp_config'],
    [{ LEDGER_COMPANY_TENANT_ID: 'missing-tenant' }, 'company_backup_missing'],
    [{ LEDGER_COMPANY_WORKSPACE_ID: '' }, 'company_mcp_config'],
    [{ LEDGER_COMPANY_BACKUP_KEY: otherKey }, 'company_backup_integrity'],
  ]) {
    const run = invoke(file, [initialize, notification, query(3, { period: '2026-10' })], options);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.trim(), `Ledger company MCP ${reason}`);
    assert.equal(run.stderr.includes(otherKey), false);
  }

  const oversized = invoke(file, ['"' + '不'.repeat(6_000) + '"']);
  assert.equal(oversized.status, 1);
  assert.equal(oversized.stdout, '');
  assert.match(oversized.stderr, /company_mcp_message_limit/);
});
