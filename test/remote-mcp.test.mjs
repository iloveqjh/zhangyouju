import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHttpServer, openStore } from '../src/platform.mjs';
import { createRemoteMcpServer } from '../src/remote-mcp.mjs';

const HOST = 'ledger-mcp.example.test';
const URL_MCP = 'https://' + HOST + '/mcp';
const META = '/.well-known/oauth-protected-resource/mcp';
const ISSUER = 'https://issuer.example.test';
const TOOL = 'ledger_monthly_brief';
const PERIOD = '2026-12';
const CURRENT = '2026-07-28';
const RPC_META = {
  'io.modelcontextprotocol/protocolVersion': CURRENT,
  'io.modelcontextprotocol/clientCapabilities': {},
};
const ENTRY = fileURLToPath(new URL('../server.mjs', import.meta.url));
const rpc = (method, params) => ({ jsonrpc: '2.0', id: 7, method, params });
const call = (args = { period: PERIOD }) => rpc('tools/call', { name: TOOL, arguments: args });
const modern = request => ({ ...request, params: { ...request.params, _meta: RPC_META } });

function send(port, { path = '/mcp', body, method = 'POST', token, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method, path, headers: {
      host: HOST, accept: 'application/json, text/event-stream',
      ...(body && { 'content-type': 'application/json' }),
      ...(token && { authorization: 'Bearer ' + token }),
      ...headers,
    } }, async response => {
      let raw = '';
      for await (const chunk of response) raw += chunk;
      resolve({ status: response.statusCode, headers: response.headers, raw, body: raw && JSON.parse(raw) });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

async function setup(t, mapGrant = binding => binding) {
  let stamp = Date.parse('2026-12-10T12:00:00Z');
  const now = () => stamp;
  const dir = await mkdtemp(join(tmpdir(), 'ledger-mcp-'));
  const path = join(dir, 'test.sqlite');
  const store = openStore(path, { now });
  const owner = store.create({ id: 'first', name: '合成甲' });
  const second = store.create({ id: 'second', name: '合成乙' });
  const { workspaceId, token } = owner;
  const appPort = await listen(t, createHttpServer({ store }));
  const manage = (method, body, id) => send(appPort, {
    path: '/v1/workspaces/' + encodeURIComponent(workspaceId) + '/tokens' + (id ? '/' + id : ''),
    method, body, token, headers: { host: '127.0.0.1:' + appPort },
  });
  // Exercise the same POST and GET as the owner dialog. A grant's public ID
  // must still be usable after the one-time secret is no longer available.
  const issued = await manage('POST', { role: 'ledger:brief', period: PERIOD, label: '合成月报' });
  assert.equal(issued.status, 201);
  const grant = issued.body;
  const listing = await manage('GET');
  assert.equal(listing.status, 200);
  const saved = listing.body.tokens.find(item => item.role === 'ledger:brief' && item.period === PERIOD);
  assert.equal(saved.id, grant.id);
  assert.ok(!Object.hasOwn(saved, 'token'));
  const full = store.issue(workspaceId, token, { role: 'ledger:read', label: '合成全账' });
  store.push(workspaceId, token, { baseVersion: 0, operations: [
    { id: 'private-id', type: 'transaction.add', data: {
      kind: 'expense', amountMinor: '9007199254740993', accountId: 'cash', merchant: 'private-name',
      note: 'private-note', date: '2026-12-01',
    } },
    { id: 'private-refund', type: 'transaction.add', data: {
      kind: 'refund', amountMinor: '3', accountId: 'cash', linkedTransactionId: 'private-id', date: '2026-12-02',
    } },
    { id: 'previous-month', type: 'transaction.add', data: {
      kind: 'income', amountMinor: '950000', accountId: 'cash', date: '2026-11-30',
    } },
  ] });
  const binding = { workspaceId, period: saved.period, grantId: saved.id, clientId: 'synthetic-client', sub: 'synthetic-user' };
  const env = {
    LEDGER_DB: path,
    LEDGER_MCP_URL: URL_MCP, LEDGER_MCP_ISSUER: ISSUER, LEDGER_MCP_INTROSPECTION_URL: ISSUER + '/introspect',
    LEDGER_MCP_CLIENT_ID: 'fixture:id', LEDGER_MCP_CLIENT_SECRET: 'fixture secret',
    LEDGER_BOOTSTRAP_TOKEN: randomBytes(32).toString('base64url'),
    LEDGER_MCP_GRANTS: JSON.stringify([mapGrant(binding, full)]),
  };
  const accessToken = randomBytes(32).toString('base64url');
  const claims = {
    active: true, iss: ISSUER, aud: [URL_MCP], token_type: 'Bearer', token_use: 'access', scope: 'ledger:brief',
    sub: binding.sub, client_id: binding.clientId, ledger_grant_id: grant.id, exp: Math.trunc(stamp / 1000) + 600,
  };
  const inspections = [];
  const targets = [];
  const provider = { claims };
  // This is an RFC 7662 fixture, not an OAuth login or a remote identity provider.
  const introspectionPort = await listen(t, createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const fields = Object.fromEntries(new URLSearchParams(body));
    inspections.push({ path: request.url, method: request.method, basic: request.headers.authorization, fields });
    if (provider.redirect) {
      response.writeHead(302, { location: '/do-not-follow' });
      return response.end();
    }
    response.writeHead(provider.status ?? 200, { 'content-type': 'application/json' });
    response.end(provider.raw ?? JSON.stringify(fields.token === accessToken ? provider.claims : { active: false }));
  }));
  const errors = [];
  const port = await listen(t, createRemoteMcpServer({
    path, env, now, logError: error => errors.push(error),
    fetchImpl(url, options) {
      targets.push(url);
      // Only this test transport rewrites the issuer origin to a loopback HTTP fixture.
      return fetch('http://127.0.0.1:' + introspectionPort + new URL(url).pathname, options);
    },
  }));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
    assert.ok(targets.every(url => url === ISSUER + '/introspect'));
  });
  const invoke = (body = call(), extra = {}) => send(port, {
    body, token: accessToken, headers: { 'mcp-protocol-version': '2025-11-25' }, ...extra,
  });
  return { port, env, provider, invoke, owner, second, grant, full, inspections, accessToken, claims, store, manage,
    advance(ms) { stamp += ms; } };
}

test('独立入口默认关闭，强制回环、HTTPS 和绑定校验，CLI 仅服务 MCP', async t => {
  const { env } = await setup(t);
  const run = (...args) => spawnSync(process.execPath, [ENTRY, ...args], {
    env: { ...env, LEDGER_HOST: '0.0.0.0', LEDGER_PORT: '0' }, encoding: 'utf8', timeout: 3000,
  });
  assert.match(run('--remote-mcp').stderr, /本机/);
  assert.match(run('--mcp', '--remote-mcp').stderr, /分别启动/);
  for (const invalid of [
    { LEDGER_MCP_URL: 'http://' + HOST + '/mcp' }, { LEDGER_MCP_URL: URL_MCP + '?secret' },
    { LEDGER_MCP_ISSUER: 'https://x:y@issuer.example.test' }, { LEDGER_MCP_INTROSPECTION_URL: URL_MCP },
    { LEDGER_MCP_CLIENT_SECRET: '' }, { LEDGER_MCP_GRANTS: '[]' }, { LEDGER_MCP_GRANTS: 'not-json' },
    { LEDGER_MCP_GRANTS: JSON.stringify([...JSON.parse(env.LEDGER_MCP_GRANTS), ...JSON.parse(env.LEDGER_MCP_GRANTS)]) },
  ]) assert.throws(() => createRemoteMcpServer({ path: env.LEDGER_DB, env: { ...env, ...invalid } }));

  for (const remote of [false, true]) {
    const child = spawn(process.execPath, [ENTRY, ...(remote ? ['--remote-mcp'] : [])], {
      env: { ...env, LEDGER_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const [output] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      const port = Number(/127\.0\.0\.1:(\d+)/.exec(output)[1]);
      const response = await send(port, { method: 'GET', path: META, headers: remote ? {} : { host: 'localhost' } });
      assert.equal(response.status, remote ? 200 : 404);
      if (remote) assert.equal((await send(port, { path: '/v1/admin/workspaces' })).status, 404);
    } finally {
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, 'exit');
        child.kill();
        await done;
      }
    }
  }
});

test('受保护资源发现、OAuth 挑战、Host 和 Origin、传输与请求大小限制', async t => {
  const { port, invoke, inspections } = await setup(t);
  for (const path of [META, '/.well-known/oauth-protected-resource']) {
    const res = await send(port, { method: 'GET', path });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      resource: URL_MCP, authorization_servers: [ISSUER], scopes_supported: ['ledger:brief'], bearer_methods_supported: ['header'],
    });
    assert.equal(res.headers['cache-control'], 'no-store');
  }
  const unauthorized = await send(port, { body: call() });
  assert.equal(unauthorized.status, 401);
  assert.ok(unauthorized.headers['www-authenticate'].includes('resource_metadata="https://' + HOST + META + '"'));
  assert.deepEqual(unauthorized.body.result._meta['mcp/www_authenticate'], [unauthorized.headers['www-authenticate']]);
  assert.equal((await send(port)).status, 401);
  const probe = await send(port, { body: rpc('initialize'), headers: { accept: '*/*' } });
  assert.equal(probe.status, 401);
  assert.match(probe.headers['www-authenticate'], /resource_metadata=/);
  for (const headers of [{ host: 'localhost' }, { origin: 'null' }, { origin: 'https://bad.example.test' }]) {
    assert.equal((await invoke(call(), { headers })).status, 403);
    assert.equal((await send(port, { method: 'GET', path: META, headers })).status, 403);
  }
  assert.equal((await invoke(call(), { path: '/mcp?access_token=bad' })).status, 404);
  assert.equal((await invoke(call(), { headers: { accept: 'application/json,text/event-stream;q=0' } })).status, 406);
  assert.equal((await invoke(call(), { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await invoke([call()])).status, 400);
  assert.equal((await invoke({ data: 'x'.repeat(32768) })).status, 413);
  for (const method of ['GET', 'DELETE']) {
    const response = await send(port, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, 'POST');
  }
  assert.equal(inspections.length, 0);
});

test('旧版无会话握手、授权工具描述和大整数退款与本地月报一致，HTTP 内省只传访问令牌', async t => {
  const { invoke, store, owner, grant, inspections, accessToken } = await setup(t);
  const initialized = await invoke(rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: {}, capabilities: {} }));
  assert.equal(initialized.body.result.protocolVersion, '2025-11-25');
  const notice = await invoke({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notice.status, 202);
  assert.equal(notice.raw, '');
  const list = (await invoke(rpc('tools/list'))).body.result.tools;
  assert.deepEqual(list.map(tool => tool.name), [TOOL]);
  assert.deepEqual(list[0]._meta.securitySchemes, [{ type: 'oauth2', scopes: ['ledger:brief'] }]);
  assert.equal(list[0].annotations.readOnlyHint, true);
  assert.deepEqual(list[0].inputSchema.properties.period.enum, [PERIOD]);
  const result = (await invoke()).body.result;
  const expected = store.brief(owner.workspaceId, grant.token, { period: PERIOD });
  assert.equal(expected.expenseMinor, '9007199254740990');
  assert.equal(expected.incomeMinor, '0');
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
  assert.doesNotMatch(JSON.stringify(result), /private|cash|workspaceId|categoryId|transaction|note|second|first/iu);
  assert.equal(inspections.length, 4);
  for (const inspect of inspections) assert.deepEqual(inspect, {
    path: '/introspect', method: 'POST', basic: 'Basic ' + Buffer.from('fixture%3Aid:fixture+secret').toString('base64'),
    fields: { token: accessToken, token_type_hint: 'access_token' },
  });
});

test('新版 server/discover 与逐请求元数据、请求头冲突、版本、工具和客户端能力', async t => {
  const { invoke } = await setup(t);
  const sendModern = (request, extra = {}) => invoke(modern(request), {
    headers: { origin: 'https://' + HOST, 'Mcp-Protocol-Version': CURRENT, 'Mcp-Method': request.method,
      ...(request.params?.name && { 'Mcp-Name': request.params.name }), ...extra },
  });
  const discovery = await sendModern(rpc('server/discover'));
  assert.ok(discovery.body.result.supportedVersions.includes(CURRENT));
  const listing = (await sendModern(rpc('tools/list'))).body.result;
  assert.equal(listing.resultType, 'complete');
  assert.equal(listing.cacheScope, 'private');
  assert.equal(listing.ttlMs, 0);
  assert.equal((await sendModern(call())).body.result.structuredContent.expenseMinor, '9007199254740990');
  assert.equal((await sendModern(call(), { 'Mcp-Name': '=?base64?' + Buffer.from(TOOL).toString('base64') + '?=' })).status, 200);
  const unsupported = await sendModern(call(), { 'Mcp-Protocol-Version': 'future' });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.error.code, -32022);
  for (const headers of [{ 'Mcp-Name': 'wrong' }, { 'Mcp-Method': 'ping' }, { 'Mcp-Protocol-Version': '2025-11-25' }]) {
    const mismatched = await sendModern(call(), headers);
    assert.equal(mismatched.status, 400);
    assert.equal(mismatched.body.error.code, -32020);
  }
  assert.equal((await sendModern(rpc('unauthorized/method'))).status, 404);
  const missing = await invoke(rpc('ping', { _meta: { 'io.modelcontextprotocol/protocolVersion': CURRENT } }), {
    headers: { 'mcp-protocol-version': CURRENT, 'mcp-method': 'ping' },
  });
  assert.equal(missing.body.error.code, -32602);
});

test('拒绝本地所有者、全账、月报与管理员令牌，不向授权服务转发', async t => {
  const { invoke, env, owner, second, full, grant, inspections } = await setup(t);
  for (const token of [owner.token, second.token, full.token, grant.token, env.LEDGER_BOOTSTRAP_TOKEN]) {
    assert.equal((await invoke(call(), { token })).status, 401);
  }
  assert.equal(inspections.length, 0);
  assert.equal((await invoke(call(), { token: 'unknown' })).status, 401);
});

test('拒绝错签发者、受众、过期、未生效、错误权限、主体、客户端、绑定和外部撤销', async t => {
  const { invoke, provider, claims, accessToken } = await setup(t);
  for (const change of [
    { active: false }, { iss: ISSUER + '/bad' }, { aud: URL_MCP + '/other' }, { aud: [URL_MCP, 'other'] },
    { exp: claims.exp - 600 }, { exp: undefined }, { exp: String(claims.exp) }, { nbf: claims.exp }, { iat: claims.exp },
    { token_type: 'refresh_token' }, { token_use: 'id' }, { cnf: { jkt: 'key' } },
  ]) {
    provider.claims = { ...claims, ...change };
    const response = await invoke();
    assert.equal(response.status, 401, JSON.stringify(change));
    assert.ok(!response.raw.includes(accessToken));
  }
  for (const change of [
    { scope: 'ledger:read' }, { scope: 'ledger:brief other' }, { client_id: 'bad' }, { sub: 'other-user' },
    { ledger_grant_id: randomUUID() }, { ledger_grant_id: undefined },
  ]) {
    provider.claims = { ...claims, ...change };
    const response = await invoke();
    assert.equal(response.status, 403);
    assert.match(response.headers['www-authenticate'], /insufficient_scope/);
  }
  provider.claims = { ...claims, aud: URL_MCP };
  assert.equal((await invoke()).status, 200);
  provider.claims = { active: false };
  assert.equal((await invoke()).status, 401);
});

test('拒绝越月、越权读取和写入，复查 REST 签发、读取、撤销与期满', async t => {
  const { invoke, grant, owner, store, manage } = await setup(t);
  for (const body of [
    call({ period: '2026-11' }), call({ period: PERIOD, workspaceId: 'second' }), call({}),
    rpc('tools/call', { name: 'ledger_transactions' }), rpc('tools/call', { name: 'ledger_summary' }),
    rpc('tools/call', { name: 'transaction.add' }), rpc('sync'),
  ]) {
    const result = await invoke(body);
    assert.ok(result.body.error);
    assert.ok(!result.raw.includes('expenseMinor'));
  }
  assert.equal(store.pull(owner.workspaceId, owner.token).version, 3);
  assert.equal((await invoke()).status, 200);
  assert.equal((await manage('DELETE', undefined, grant.id)).status, 204);
  assert.equal((await invoke()).status, 403);
  assert.equal((await invoke(rpc('tools/list'))).status, 403);

  const expiring = await setup(t);
  expiring.claims.exp += 7 * 86400;
  expiring.advance(7 * 86400000);
  assert.equal((await expiring.invoke()).status, 403);
});

test('映射账本或月份错误、全账授权 ID 均无法读取', async t => {
  for (const change of [{ workspaceId: 'second' }, { period: '2026-10' }]) {
    const { invoke } = await setup(t, binding => ({ ...binding, ...change }));
    assert.equal((await invoke()).status, 403);
  }
  const { invoke, claims, full } = await setup(t, (binding, key) => ({ ...binding, grantId: key.id }));
  claims.ledger_grant_id = full.id;
  assert.equal((await invoke()).status, 403);
});

test('内省异常、重定向、畸形或过大响应一律拒绝且不泄漏上游错误', async t => {
  const { invoke, provider, inspections } = await setup(t);
  for (const fault of [
    { status: 503 }, { redirect: true }, { raw: 'secret' }, { raw: '{}' }, { raw: JSON.stringify('x'.repeat(65537)) },
  ]) {
    Object.assign(provider, { status: undefined, redirect: false, raw: undefined }, fault);
    const response = await invoke();
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: 'temporarily_unavailable' });
  }
  assert.equal(inspections.length, 5);
});
