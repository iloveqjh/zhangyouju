import { once } from 'node:events';
import { resolve } from 'node:path';
import { CompanyBackupError, openCompanyBackupStore } from '../src/company-cloud-backup.mjs';
import { companyPeriodBrief } from '../src/company-period-review.mjs';
import { companyFinancialReports } from '../src/company-reports.mjs';
import { LedgerError } from '../src/core.mjs';

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const maximumMessageBytes = 16_384;
const periodPattern = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/u;
const periodTool = (name, description) => ({
  name, description,
  inputSchema: {
    type: 'object', properties: { period: { type: 'string', pattern: periodPattern.source } },
    required: ['period'], additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
});
const tools = [
  periodTool('ledger_company_reports', '读取启动时选定的公司备份中的资产负债、本月和本年累计损益，金额为人民币分字符串。'),
  periodTool('ledger_company_review', '检查同一份公司备份的月结阻塞、凭证和银行对账数量及建议复核步骤，金额为人民币分字符串。'),
];

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const success = (id, result) => ({ jsonrpc: '2.0', id, result });
const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const content = text => [{ type: 'text', text }];
const incomeTotals = ({ revenueMinor, expenseMinor, resultMinor }) => ({ revenueMinor, expenseMinor, resultMinor });

function selectedBackup(env) {
  const database = env.LEDGER_COMPANY_BACKUP_DB;
  const tenantId = env.LEDGER_COMPANY_TENANT_ID;
  const companyId = env.LEDGER_COMPANY_WORKSPACE_ID;
  const revision = env.LEDGER_COMPANY_BACKUP_VERSION;
  const version = revision === undefined ? undefined : Number(revision);
  if (!database?.trim() || database === ':memory:' || !tenantId?.trim() || !companyId?.trim()
    || (revision !== undefined && (!/^[1-9]\d*$/u.test(revision) || !Number.isSafeInteger(version)))) {
    throw new CompanyBackupError('company_mcp_config', '公司报告进程需要由运营者选定备份库、租户与账本。');
  }
  const store = openCompanyBackupStore(resolve(database), { key: env.LEDGER_COMPANY_BACKUP_KEY, readOnly: true });
  try {
    return store.restore({ tenantId, companyId, version });
  } finally {
    store.close();
  }
}

function summarize({ version, backup }, period) {
  const { periodClosed, openingConfirmed, yearToDateClosed, yearToDateFrom, balance, income } = companyFinancialReports(backup.snapshot, period);
  return {
    sourceBackupVersion: version, period, currency: 'CNY', periodClosed, openingConfirmed, yearToDateClosed, yearToDateFrom,
    balance: {
      assetsMinor: balance.assetsMinor, liabilitiesMinor: balance.liabilitiesMinor, equityMinor: balance.equityMinor,
      differenceMinor: balance.differenceMinor, balanced: balance.balanced,
    },
    monthly: incomeTotals(income.monthly),
    yearToDate: incomeTotals(income.yearToDate),
  };
}

function createResponder(selection) {
  let protocolVersion;
  let initialized = false;
  return line => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return failure(null, -32700, 'Parse error');
    }
    if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return failure(null, -32600, 'Invalid request');
    }
    const { id, method, params } = request;
    if (id === undefined) {
      if (method === 'notifications/initialized' && protocolVersion) initialized = true;
      return undefined;
    }
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) return failure(null, -32600, 'Invalid request ID');
    if (method === 'ping') return success(id, {});
    if (method === 'initialize') {
      if (protocolVersion || !isRecord(params) || !isRecord(params.capabilities) || !isRecord(params.clientInfo)
        || typeof params.protocolVersion !== 'string') return failure(id, -32602, 'Invalid initialization');
      protocolVersion = protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : protocolVersions[0];
      return success(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ledger-company', version: '0.1.0' } });
    }
    if (!initialized) return failure(id, -32000, 'MCP client must initialize first');
    if (method === 'tools/list') return success(id, { tools });
    if (method !== 'tools/call') return failure(id, -32601, 'Method not found');
    if (!isRecord(params) || !tools.some(tool => tool.name === params.name)) return failure(id, -32602, 'Unknown tool');
    const args = params.arguments;
    if (Object.keys(params).some(key => !['name', 'arguments', '_meta'].includes(key))
      || !isRecord(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'period')
      || typeof args.period !== 'string' || !periodPattern.test(args.period)) return failure(id, -32602, 'Invalid tool arguments');
    try {
      // Only the shared aggregate brief can leave the process, never the full review package.
      const data = params.name === 'ledger_company_review'
        ? { ...companyPeriodBrief(selection.backup.snapshot, args.period), sourceBackupVersion: selection.version }
        : summarize(selection, args.period);
      const result = { content: content(JSON.stringify(data)) };
      if (protocolVersion >= '2025-06-18') result.structuredContent = data;
      return success(id, result);
    } catch (error) {
      if (error instanceof LedgerError && error.code === 'company_period') {
        return success(id, { isError: true, content: content('该期间早于账本启用月份。') });
      }
      return failure(id, -32603, 'Internal error');
    }
  };
}

function checkMessageSize(text) {
  if (Buffer.byteLength(text, 'utf8') > maximumMessageBytes) {
    throw new CompanyBackupError('company_mcp_message_limit', '公司报告请求超过大小上限。');
  }
}

async function main() {
  const respond = createResponder(selectedBackup(process.env));
  let pending = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    pending += chunk;
    let boundary = pending.indexOf('\n');
    while (boundary !== -1) {
      const line = pending.slice(0, boundary);
      checkMessageSize(line);
      pending = pending.slice(boundary + 1);
      boundary = pending.indexOf('\n');
      if (!line.trim()) continue;
      const response = respond(line);
      if (response && !process.stdout.write(JSON.stringify(response) + '\n')) await once(process.stdout, 'drain');
    }
    checkMessageSize(pending);
  }
}

main().catch(error => {
  const code = error instanceof CompanyBackupError ? error.code : 'company_mcp_unavailable';
  process.stderr.write('Ledger company MCP ' + code + '\n');
  process.exitCode = 1;
});
