import { mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { requestCompanyAssistant } from './src/company-assist.mjs';
import { createCompanyBackupAccess } from './src/company-backup-access.mjs';
import { openCompanyBackupStore } from './src/company-cloud-backup.mjs';
import { createLedgerMcp, createHttpServer, openStore } from './src/platform.mjs';

const env = process.env;
const databasePath = env.LEDGER_DB || 'data/ledger.sqlite';

function usesPersonalDatabase(path) {
  if (resolve(path) === resolve(databasePath)) return true;
  if (databasePath === ':memory:') return false;
  const options = { bigint: true, throwIfNoEntry: false };
  const personal = statSync(databasePath, options);
  const candidate = statSync(path, options);
  return Boolean(personal && candidate && personal.ino !== 0n && personal.ino === candidate.ino && personal.dev === candidate.dev);
}

function openOptionalCompanyBackup(host) {
  if (env.LEDGER_COMPANY_BACKUP_HTTP !== '1') return null;
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('公司备份服务只允许本机 HTTP 监听。');
  const path = env.LEDGER_COMPANY_BACKUP_DB;
  if (!path || path === ':memory:' || usesPersonalDatabase(path)) throw new Error('请配置独立的公司备份数据库文件。');
  let grants;
  try { grants = JSON.parse(env.LEDGER_COMPANY_BACKUP_ACCESS || '[]'); } catch { throw new Error('公司备份授权配置不是有效的 JSON。'); }
  if (!Array.isArray(grants) || grants.length === 0) throw new Error('启用公司备份服务需要至少一项公司专用授权。');
  mkdirSync(dirname(path), { recursive: true });
  const vault = openCompanyBackupStore(path, { key: env.LEDGER_COMPANY_BACKUP_KEY });
  try {
    return { vault, access: createCompanyBackupAccess(vault, grants) };
  } catch (error) {
    vault.close();
    throw error;
  }
}

async function run() {
  const mcp = process.argv.includes('--mcp');
  if (process.argv.includes('--remote-mcp')) {
    if (mcp) throw new Error('--mcp 和 --remote-mcp 需分别启动。');
    const host = env.LEDGER_HOST || '127.0.0.1';
    if (!['127.0.0.1', '::1'].includes(host)) throw new Error('远程 MCP 仅允许本机监听，请在独立域名配置 HTTPS 反向代理。');
    const { createRemoteMcpServer } = await import('./src/remote-mcp.mjs');
    const server = createRemoteMcpServer({
      path: databasePath, env,
      logError: error => console.error('MCP request failed (' + (error.code || error.name) + ')'),
    });
    return listen(server, host, parsePort('4174'), 'Ledger remote MCP');
  }
  if (!mcp && databasePath !== ':memory:') mkdirSync(dirname(databasePath), { recursive: true });
  const store = openStore(databasePath, { readOnly: mcp });
  if (mcp) {
    try {
      const respond = createLedgerMcp({ store, workspaceId: env.LEDGER_WORKSPACE_ID, token: env.LEDGER_READ_TOKEN });
      let pending = '';
      process.stdin.setEncoding('utf-8');
      for await (const chunk of process.stdin) {
        pending += chunk;
        let boundary = pending.indexOf('\n');
        while (boundary >= 0 && boundary <= 128_000) {
          const line = pending.slice(0, boundary).trim();
          pending = pending.slice(boundary + 1);
          if (line) {
            const response = respond(line);
            if (response) process.stdout.write(JSON.stringify(response) + '\n');
          }
          boundary = pending.indexOf('\n');
        }
        if (pending.length > 128_000) throw new Error('MCP message exceeded the input limit.');
      }
    } finally {
      store.close();
    }
    return;
  }

  const host = env.LEDGER_HOST || '127.0.0.1';
  const port = parsePort('4173');
  const proxyHosts = (env.LEDGER_ALLOWED_HOSTS || '').split(',').map(item => item.trim()).filter(Boolean);
  if (!['0.0.0.0', '::'].includes(host)) proxyHosts.push(host.includes(':') ? `[${host}]` : host);
  const companyBackup = openOptionalCompanyBackup(host);
  const server = createHttpServer({
    store,
    bootstrapToken: env.LEDGER_BOOTSTRAP_TOKEN || undefined,
    hosts: proxyHosts,
    assistantOptions: env.LEDGER_ASSISTANT_ENABLED === '1' ? { env } : undefined,
    companyAssistant: env.LEDGER_COMPANY_AI_ENABLED === '1'
      ? (dto, { consent }) => requestCompanyAssistant(dto, { consent, env })
      : undefined,
    companyBackupAccess: companyBackup?.access,
    logError: error => console.error(`Ledger request failed (${error.code || error.name})`),
  });
  server.on('close', () => {
    companyBackup?.vault.close();
    store.close();
  });
  listen(server, host, port, 'Ledger');
}

function parsePort(defaultPort) {
  const port = Number(env.LEDGER_PORT || defaultPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('LEDGER_PORT is invalid.');
  return port;
}

function listen(server, host, port, label) {
  server.listen(port, host, () => {
    const address = server.address();
    const hostname = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    console.log(`${label} → http://${hostname}:${address.port}`);
  });
  process.on('SIGINT', () => server.close());
  process.on('SIGTERM', () => server.close());
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
