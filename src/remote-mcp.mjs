import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { monthlyBrief } from './assistant.mjs';
import { createJsonServer, json, readJson } from './platform.mjs';
import { createRemoteAuthorization } from './remote-oauth.mjs';

const CURRENT = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
const VERSIONS = [CURRENT, ...LEGACY];
const PROTOCOL = 'io.modelcontextprotocol/protocolVersion';
const CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO = { name: 'ledger-monthly-brief', version: '1.0.0' };
const TOOL = 'ledger_monthly_brief';
const PRIVATE = { ttlMs: 0, cacheScope: 'private' };

function descriptor(period) {
  const securitySchemes = [{ type: 'oauth2', scopes: ['ledger:brief'] }];
  return {
    name: TOOL,
    description: '仅查已授权的个人账本自然月收支及笔数。金额为人民币分整数字符串，expenseMinor 已扣退款。无明细、商户、账户或备注。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['period'],
      properties: { period: { type: 'string', enum: [period] } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    securitySchemes, _meta: { securitySchemes },
  };
}

function record(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

// The SQL statement reads a snapshot and the owner's still-live grant together.
// Discovery and keepalives never materialize the snapshot.
function openReader(path) {
  if (!path || path === ':memory:') throw new Error('远程月报需要已有的个人数据库文件。');
  const db = new DatabaseSync(path, { readOnly: true, timeout: 3000 });
  try {
    const known = db.prepare(
      'SELECT 1 FROM credential WHERE token_hash = ? UNION ALL SELECT 1 FROM brief_grant WHERE token_hash = ? LIMIT 1'
    );
    const authorized = db.prepare(
      'SELECT CASE WHEN ? THEN w.snapshot END AS snapshot FROM brief_grant g ' +
      'JOIN workspace w ON w.id = g.workspace_id WHERE g.id = ? AND g.workspace_id = ? ' +
      'AND g.period = ? AND g.revoked_at IS NULL AND g.issued_at <= ? AND g.expires_at > ?'
    );
    return {
      localToken(token) {
        const digest = createHash('sha256').update(token).digest('hex');
        return Boolean(known.get(digest, digest));
      },
      read({ grantId, workspaceId, period }, needSnapshot, timestamp) {
        const instant = new Date(timestamp).toISOString();
        return authorized.get(Number(needSnapshot), grantId, workspaceId, period, instant, instant);
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function rejectAccess(response, status, challenge, message) {
  if (status === 503) return json(response, 503, { error: 'temporarily_unavailable' });
  const [error, description] = status === 401
    ? ['invalid_token', 'A valid access token is required']
    : ['insufficient_scope', 'A matching monthly grant is required'];
  const value = challenge + ', error="' + error + '", error_description="' + description + '"';
  response.setHeader('www-authenticate', value);
  if (message?.method === 'tools/call' && (typeof message.id === 'string' || Number.isSafeInteger(message.id))) {
    const result = {
      isError: true, content: [{ type: 'text', text: description }],
      _meta: { 'mcp/www_authenticate': [value] },
    };
    if (message.params?._meta?.[PROTOCOL] === CURRENT) result.resultType = 'complete';
    return json(response, status, { jsonrpc: '2.0', id: message.id, result });
  }
  return json(response, status, { error });
}

function decodedName(value) {
  if (value?.startsWith('=?base64?') && value.endsWith('?=')) {
    const encoded = value.slice(9, -2);
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) return null;
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  }
  return value;
}

function dispatch(response, headers, message, binding, row) {
  const { method, params = {}, id } = message;
  const failure = (status, code, text, data) => json(response, status, {
    jsonrpc: '2.0', id: typeof id === 'string' || Number.isSafeInteger(id) ? id : null,
    error: { code, message: text, data },
  });
  if (message.jsonrpc !== '2.0' || typeof method !== 'string' || !record(params)
    || (id !== undefined && !Number.isSafeInteger(id) && typeof id !== 'string')) {
    return failure(400, -32600, 'Invalid request');
  }

  const version = headers['mcp-protocol-version'];
  const bodyVersion = params._meta?.[PROTOCOL];
  const modern = version === CURRENT || bodyVersion !== undefined || method === 'server/discover';
  if (version !== undefined && !VERSIONS.includes(version)) {
    return failure(400, -32022, 'Unsupported protocol version', { requested: version, supported: VERSIONS });
  }
  if (modern) {
    const name = method === 'resources/read' ? params.uri : params.name;
    const named = ['tools/call', 'resources/read', 'prompts/get'].includes(method);
    if (!version || version !== bodyVersion || version !== CURRENT || headers['mcp-method'] !== method
      || (named && (typeof name !== 'string' || decodedName(headers['mcp-name']) !== name))
      || (!named && headers['mcp-name'] !== undefined)) {
      return failure(400, -32020, 'Header mismatch');
    }
    if (!record(params._meta?.[CAPABILITIES])) return failure(400, -32602, 'Missing client capabilities');
  }
  if (id === undefined) {
    if (!method.startsWith('notifications/')) return failure(400, -32600, 'Missing request ID');
    response.writeHead(202);
    return response.end();
  }
  const success = result => json(response, 200, { jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result } : result });
  if (method === 'ping') return success({});
  if (modern && method === 'server/discover') {
    return success({ supportedVersions: VERSIONS, capabilities: { tools: {} }, ...PRIVATE,
      _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } });
  }
  if (!modern && method === 'initialize') {
    if (!record(params.capabilities) || !record(params.clientInfo) || typeof params.protocolVersion !== 'string') {
      return failure(200, -32602, 'Invalid initialization');
    }
    return success({
      protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0],
      capabilities: { tools: {} }, serverInfo: SERVER_INFO,
    });
  }
  if (method === 'tools/list') {
    return success({ tools: [descriptor(binding.period)], ...(modern ? PRIVATE : {}) });
  }
  if (method !== 'tools/call') return failure(modern ? 404 : 200, -32601, 'Method not found');
  if (params.name !== TOOL || Object.keys(params).some(key => !['arguments', 'name', '_meta'].includes(key))
    || !record(params.arguments) || Object.keys(params.arguments).length !== 1 || params.arguments.period !== binding.period) {
    return failure(200, -32602, 'Only the granted monthly brief is available');
  }
  const brief = monthlyBrief(JSON.parse(row.snapshot), binding.period);
  return success({
    content: [{ type: 'text', text: JSON.stringify(brief) }],
    ...(version === '2025-03-26' ? {} : { structuredContent: brief }),
  });
}

function acceptsRpc(header = '') {
  const types = header.toLowerCase().split(',').filter(value => !/;\s*q\s*=\s*0(?:\.0*)?\s*(?:;|$)/.test(value))
    .map(value => value.split(';')[0].trim());
  return ['application/json', 'text/event-stream'].every(type => types.includes(type));
}

// Stateless Streamable HTTP: single JSON replies, no sessions, subscriptions or SSE.
export function createRemoteMcpServer({ path, env, fetchImpl, now = Date.now, logError }) {
  const auth = createRemoteAuthorization({ env, fetchImpl, now });
  const reader = openReader(path);
  const server = createJsonServer(async (request, response) => {
    const { headers, method, url } = request;
    if (headers.host?.toLowerCase() !== auth.resource.host || request.headersDistinct.host?.length !== 1
      || (headers.origin !== undefined && headers.origin !== auth.resource.origin)) {
      return json(response, 403, { error: 'forbidden_origin' });
    }
    if (url === auth.metadataPath || url === '/.well-known/oauth-protected-resource') {
      if (method === 'GET') return json(response, 200, auth.metadata);
      response.setHeader('allow', 'GET');
      return json(response, 405, { error: 'method_not_allowed' });
    }
    if (url !== '/mcp') return json(response, 404, { error: 'not_found' });
    if (method !== 'POST') {
      response.setHeader('allow', 'POST');
      return json(response, 405, { error: 'method_not_allowed' });
    }
    // A discovery probe may carry a generic Accept header. Challenge it before
    // content negotiation so the client can locate the authorization server.
    const supported = acceptsRpc(headers.accept);
    if (!headers.authorization && (!headers['content-type'] || !supported)) return rejectAccess(response, 401, auth.challenge);
    if (!supported) return json(response, 406, { error: 'accept_json_and_event_stream' });
    if (request.headersDistinct.authorization?.length > 1) return json(response, 400, { error: 'invalid_request' });
    const message = await readJson(request, 32_768);
    const controller = new AbortController();
    response.once('close', () => controller.abort());
    const { status, binding } = await auth.authorize(headers.authorization, reader.localToken, controller.signal);
    if (response.destroyed) return;
    if (!binding) return rejectAccess(response, status, auth.challenge, message);
    const row = reader.read(binding, message.method === 'tools/call', now());
    if (!row) return rejectAccess(response, 403, auth.challenge, message);
    return dispatch(response, headers, message, binding, row);
  }, logError);
  server.once('close', reader.close);
  return server;
}
