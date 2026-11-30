import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CompanyBackupError, MAX_COMPANY_BACKUP_BYTES, openCompanyBackupStore } from '../src/company-cloud-backup.mjs';

const usage = `Ledger 公司账本备份库

设置环境变量 LEDGER_COMPANY_BACKUP_KEY，值为 32 个随机字节的 base64url 编码。

node scripts/company-backup.mjs save --db 路径 --tenant 租户 --company 账本 --expected-version 0 (--input 文件 | --stdin)
node scripts/company-backup.mjs list --db 路径 --tenant 租户 --company 账本 [--limit 20]
node scripts/company-backup.mjs restore --db 路径 --tenant 租户 --company 账本 [--version 1] (--output 新文件 | --stdout)
`;

const commonOptions = ['db', 'tenant', 'company'];
const commandOptions = {
  save: ['expected-version', 'input', 'stdin'],
  list: ['limit'],
  restore: ['version', 'output', 'stdout'],
};

function usageError() {
  return new CompanyBackupError('company_backup_usage', '命令或选项无效。运行 node scripts/company-backup.mjs --help 查看用法。');
}

function safeNumber(value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value ?? '') || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw usageError();
  }
  return number;
}

function commandArguments([command, ...flags]) {
  if (command === undefined || command === '--help' || command === '-h') return null;
  if (!Object.hasOwn(commandOptions, command)) throw usageError();
  const accepted = [...commonOptions, ...commandOptions[command]];
  const definitions = Object.fromEntries(accepted.map(name => [name, { type: 'string' }]));
  if (command === 'save') {
    definitions.input.short = 'i';
    definitions.stdin.type = 'boolean';
  } else if (command === 'restore') {
    definitions.output.short = 'o';
    definitions.stdout.type = 'boolean';
  }
  let parsed;
  try {
    parsed = parseArgs({ args: flags, options: definitions, strict: true, tokens: true });
  } catch {
    throw usageError();
  }
  const { values, tokens } = parsed;
  if (!commonOptions.every(name => values[name]?.trim()) || tokens.some(token => token.kind !== 'option')
    || new Set(tokens.map(token => token.name)).size !== tokens.length
    || values.db === ':memory:') throw usageError();
  const scope = { tenantId: values.tenant, companyId: values.company };
  const database = resolve(values.db);
  if (command === 'save') {
    const fromFile = values.input !== undefined;
    if (fromFile === (values.stdin === true) || (fromFile && !values.input.trim())) throw usageError();
    return { command, scope, database, expectedVersion: safeNumber(values['expected-version'], 0), input: values.input };
  }
  if (command === 'restore') {
    const toFile = values.output !== undefined;
    if (toFile === (values.stdout === true) || (toFile && !values.output.trim())) throw usageError();
    const version = values.version === undefined ? undefined : safeNumber(values.version, 1);
    return { command, scope, database, version, output: values.output };
  }
  const limit = values.limit === undefined ? undefined : safeNumber(values.limit, 1, 100);
  return { command, scope, database, limit };
}

async function loadBackup(path) {
  const stream = path === undefined ? process.stdin : createReadStream(path);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_COMPANY_BACKUP_BYTES) throw new Error('size limit');
      chunks.push(chunk);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    return JSON.parse(text);
  } catch {
    throw new CompanyBackupError('company_backup_input', '无法读取备份。请提供 16 MiB 以内的 UTF-8 JSON。');
  }
}

async function exportBackup(path, text) {
  let target;
  try {
    target = await open(path, 'wx', 0o600);
    await target.writeFile(text, 'utf8');
    await target.sync();
    await target.close();
  } catch (error) {
    if (target) {
      await target.close().catch(() => {});
      await unlink(path).catch(() => {});
    }
    const message = error.code === 'EEXIST' ? '恢复目标已存在，请指定新的文件。' : '无法将备份写入所选位置。';
    throw new CompanyBackupError('company_backup_output', message);
  }
}

async function main() {
  const args = commandArguments(process.argv.slice(2));
  if (!args) {
    process.stdout.write(usage);
    return;
  }
  const { command, scope, database } = args;
  const uploaded = command === 'save' ? await loadBackup(args.input) : undefined;
  const store = openCompanyBackupStore(database, { key: process.env.LEDGER_COMPANY_BACKUP_KEY, readOnly: command !== 'save' });
  try {
    if (command === 'save') {
      const metadata = store.save({ ...scope, expectedVersion: args.expectedVersion, backup: uploaded });
      process.stdout.write(JSON.stringify(metadata) + '\n');
    } else if (command === 'list') {
      process.stdout.write(JSON.stringify(store.list({ ...scope, limit: args.limit })) + '\n');
    } else {
      const { backup, ...metadata } = store.restore({ ...scope, version: args.version });
      const serialized = JSON.stringify(backup);
      if (args.output !== undefined) {
        await exportBackup(args.output, serialized);
        process.stdout.write(JSON.stringify(metadata) + '\n');
      } else {
        process.stdout.write(serialized);
      }
    }
  } finally {
    store.close();
  }
}

main().catch(error => {
  if (error instanceof CompanyBackupError) {
    const conflict = error.currentVersion === undefined ? '' : ` 当前版本 ${error.currentVersion}。`;
    process.stderr.write(`${error.code} ${error.message}${conflict}\n`);
  } else {
    process.stderr.write('company_backup_failed 公司备份操作未完成。\n');
  }
  process.exitCode = 1;
});
