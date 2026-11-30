import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHttpServer, createLedgerMcp, openStore } from '../src/platform.mjs';

const bootstrapToken = 'synthetic-only-0123456789-test-bootstrap-token';

async function harness(t, options = {}) {
  const store = openStore();
  const errors = [];
  const server = createHttpServer({ store, logError: error => errors.push(error), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
    assert.deepEqual(errors, []);
  });

  async function request(path, token, method = 'GET', body) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(origin + path, { method, headers, body: JSON.stringify(body) });
    const data = response.status === 204 ? null : await response.json();
    return { status: response.status, data, headers: response.headers };
  }

  return { request, origin };
}

function operation(id, name = id) {
  return { id, type: 'tag.add', data: { name } };
}

test('empty config disables provisioning, denies invalid hosts, and keeps private files off HTTP', async t => {
  const { request, origin } = await harness(t);
  const health = await request('/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.match(health.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await request('/v1/admin/workspaces', bootstrapToken, 'POST', { name: '测试' })).status, 404);
  assert.equal((await request('/src/platform.mjs')).status, 404);
  assert.equal((await request('/data/ledger.sqlite')).status, 404);
  const badHostStatus = await new Promise((resolve, reject) => {
    get(origin + '/healthz', { headers: { host: 'other.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(badHostStatus, 403);
});

test('HTTP role boundaries and workspace isolation cover reads, writes, and grants', async t => {
  const { request, origin } = await harness(t, { bootstrapToken });
  const first = await request('/v1/admin/workspaces', bootstrapToken, 'POST', { name: '测试甲' });
  const second = await request('/v1/admin/workspaces', bootstrapToken, 'POST', { name: '测试乙' });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  const a = `/v1/workspaces/${first.data.workspaceId}`;
  const b = `/v1/workspaces/${second.data.workspaceId}`;
  const owner = first.data.token;
  assert.equal((await request(a + '/sync')).status, 401);
  assert.equal((await request(a + '/sync', bootstrapToken)).status, 401);
  assert.equal((await request(b + '/summary', owner)).status, 401);
  assert.equal((await request(b + '/tokens', owner)).status, 401);
  const created = await request(a + '/tokens', owner, 'POST', { role: 'ledger:read', label: '测试只读' });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const readToken = created.data.token;
  assert.equal((await request(a + '/summary', readToken)).data.incomeMinor, '0');
  assert.equal((await request(a + '/transactions', readToken)).status, 200);
  assert.equal((await request(b + '/transactions', readToken)).status, 401);
  assert.equal((await request(a + '/sync', readToken)).status, 403);
  assert.equal((await request(a + '/sync', readToken, 'POST', { baseVersion: 0, operations: [operation('tag-0')] })).status, 403);
  assert.equal((await request(a + '/tokens', readToken, 'POST', { role: 'editor', label: '提权尝试' })).status, 403);
  const list = await request(a + '/tokens', owner);
  assert.equal(list.status, 200);
  assert.equal(list.data.tokens.length, 2);
  assert.ok(list.data.tokens.every(grant => !Object.hasOwn(grant, 'token') && !Object.hasOwn(grant, 'token_hash')));
  const viewer = (await request(a + '/tokens', owner, 'POST', { role: 'viewer', label: '测试查看者' })).data.token;
  assert.equal((await request(a + '/sync', viewer)).status, 200);
  assert.equal((await request(a + '/sync', viewer, 'POST', { baseVersion: 0, operations: [operation('tag-0')] })).status, 403);
  const malformed = async (path, key) => {
    const response = await fetch(origin + path, { method: 'POST', body: '{', headers: {
      authorization: `Bearer ${key}`, 'content-type': 'application/json',
    } });
    const body = await response.json();
    return [response.status, body.code];
  };
  assert.deepEqual(await malformed(a + '/sync', viewer), [403, 'insufficient_scope']);
  assert.deepEqual(await malformed(a + '/tokens', viewer), [403, 'insufficient_scope']);
  assert.deepEqual(await malformed(b + '/sync', owner), [401, 'invalid_token']);
  assert.deepEqual(await malformed(a + '/sync', owner), [400, 'invalid_json']);
  assert.equal((await request(b + '/tokens/' + created.data.id, second.data.token, 'DELETE')).status, 404);
  assert.equal((await request(a + '/tokens/' + created.data.id, owner, 'DELETE')).status, 204);
  assert.equal((await request(a + '/summary', readToken)).status, 401);
  assert.ok((await request(a + '/tokens', owner)).data.tokens.find(grant => grant.id === created.data.id).revokedAt);
});

test('atomic sync handles concurrent devices, exact retries, and invalid batches', async t => {
  const { request } = await harness(t, { bootstrapToken });
  const { data: { workspaceId, token } } = await request('/v1/admin/workspaces', bootstrapToken, 'POST', { name: '同步测试' });
  const base = `/v1/workspaces/${workspaceId}`;
  const editor = (await request(base + '/tokens', token, 'POST', { role: 'editor', label: '第二设备' })).data.token;
  const firstOp = operation('concurrent-a');
  const secondOp = operation('concurrent-b');
  const push = (key, baseVersion, operations) => request(base + '/sync', key, 'POST', { baseVersion, operations });
  const [first, second] = await Promise.all([
    push(token, 0, [firstOp]),
    push(editor, 0, [secondOp]),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  const [saved, waiting] = first.status === 200 ? [firstOp, secondOp] : [secondOp, firstOp];
  assert.equal((await push(token, 1, [waiting])).data.version, 2);
  assert.equal((await push(token, 0, [saved])).data.version, 2);
  assert.equal((await push(token, 0, [saved, operation('new-stale')])).status, 409);
  assert.equal((await push(token, 0, [operation(saved.id, 'mismatched')])).status, 409);
  assert.equal((await push(token, 99, [saved])).status, 409);
  const failure = await push(token, 2, [operation('must-rollback'), { id: 'invalid', type: 'missing', data: {} }]);
  assert.equal(failure.status, 400);
  const pull = await request(base + '/sync', token);
  assert.equal(pull.data.version, 2);
  assert.equal(pull.data.snapshot.tags.some(tag => tag.name === 'must-rollback'), false);
});

test('file-backed data persists exact strings and uses the same ledger report', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ledger-platform-'));
  const path = join(temp, 'ledger.sqlite');
  let store = openStore(path);
  t.after(async () => {
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  const { workspaceId, token, snapshot } = store.create({ id: 'persistence-case', name: '数据持久化' });
  const category = snapshot.categories.find(item => item.direction === 'income'
    && !snapshot.categories.some(child => child.parentId === item.id));
  const accountId = snapshot.accounts[0].id;
  const amountMinor = '9007199254740993';
  const income = date => ({
    id: `income-${date}`,
    type: 'transaction.add',
    data: {
      kind: 'income',
      date,
      accountId,
      amountMinor,
      splits: [{ categoryId: category.id, amountMinor }],
    },
  });
  store.push(workspaceId, token, { baseVersion: 0, operations: [income('2026-11-01'), income('2026-11-02')] });
  const grant = store.issue(workspaceId, token, { role: 'ledger:read', label: '测试报表' });
  store.close();
  store = openStore(path);
  const summary = store.summary(workspaceId, grant.token, {});
  assert.equal(summary.version, 2);
  assert.equal(summary.incomeMinor, '18014398509481986');
  assert.equal(summary.transactionIds.length, 2);
  assert.equal(summary.byCategory.find(row => row.categoryId === category.id).name, category.name);
  assert.equal(summary.balances[0].name, '现金');
  const singleDay = store.summary(workspaceId, grant.token, { from: '2026-11-02', to: '2026-11-02' });
  assert.equal(singleDay.incomeMinor, amountMinor);
  const transactions = store.transactions(workspaceId, grant.token, { limit: '1' });
  assert.equal(transactions.total, 2);
  assert.equal(transactions.items[0].date, '2026-11-02');
  assert.equal(transactions.items[0].amountMinor, amountMinor);
  assert.equal(transactions.nextOffset, 1);
  assert.throws(() => store.summary(workspaceId, grant.token, { from: '2026-02-30' }), { status: 400 });
  assert.throws(() => store.transactions(workspaceId, grant.token, { offset: '-1' }), { status: 400 });
});

test('stdio MCP negotiation exposes only reads and rechecks revocation', t => {
  const store = openStore();
  t.after(() => store.close());
  const { workspaceId, token } = store.create({ name: 'MCP 测试' });
  assert.throws(() => createLedgerMcp({ store, workspaceId, token }), { status: 403 });
  const grant = store.issue(workspaceId, token, { role: 'ledger:read', label: 'MCP 测试令牌' });
  const mcp = createLedgerMcp({ store, workspaceId, token: grant.token });
  const send = (method, params, id = 1) => mcp(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
  assert.equal(send('tools/list').error.code, -32000);
  const start = send('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'ledger-tests', version: '1.0.0' },
  });
  assert.equal(start.result.protocolVersion, '2025-11-25');
  assert.equal(mcp('{"jsonrpc":"2.0","method":"notifications/initialized"}'), undefined);
  const listed = send('tools/list').result.tools;
  assert.deepEqual(listed.map(tool => tool.name), ['ledger_summary', 'ledger_transactions']);
  assert.ok(listed.every(tool => tool.annotations.readOnlyHint));
  const reported = send('tools/call', { name: 'ledger_summary', arguments: {} });
  assert.equal(JSON.parse(reported.result.content[0].text).netMinor, '0');
  assert.equal(send('tools/call', { name: 'ledger_summary', arguments: { workspaceId: 'another-workspace' } }).error.code, -32602);
  assert.equal(send('tools/call', { name: 'ledger_write', arguments: {} }).error.code, -32602);
  store.revoke(workspaceId, token, grant.id);
  assert.equal(send('tools/call', { name: 'ledger_summary' }).result.isError, true);
});

test('MCP subprocess emits JSON-RPC lines over stdio from the file-backed workspace', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'ledger-mcp-'));
  const path = join(temp, 'ledger.sqlite');
  const store = openStore(path);
  t.after(async () => {
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  const { workspaceId, token } = store.create({ name: 'MCP 子进程测试' });
  const grant = store.issue(workspaceId, token, { role: 'ledger:read', label: 'MCP 子进程测试令牌' });
  const entry = fileURLToPath(new URL('../server.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry, '--mcp'], {
    env: { ...process.env, LEDGER_DB: path, LEDGER_WORKSPACE_ID: workspaceId, LEDGER_READ_TOKEN: grant.token },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill(), 5000);
  t.after(() => clearTimeout(timeout));
  const requests = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ledger-tests', version: '1.0.0' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'ledger_transactions' } },
  ];
  child.stdin.end(requests.map(request => JSON.stringify({ jsonrpc: '2.0', ...request })).join('\n') + '\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  const lines = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(JSON.parse(lines[1].result.content[0].text).items, []);
});
