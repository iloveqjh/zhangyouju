import { PERIOD_PATTERN } from './assistant.mjs';

const SCOPE = 'ledger:brief';
const METADATA_PATH = '/.well-known/oauth-protected-resource/mcp';
const BINDING_KEYS = ['clientId', 'sub', 'workspaceId', 'period', 'grantId'];

function text(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

function endpoint(value, name) {
  if (text(value) && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !/[?#]/.test(value)
      && (url.href === value || url.origin === value)) return url;
  }
  throw new Error(name + ' 必须是规范 HTTPS 地址，不能含凭据、查询参数或片段。');
}

function bindings(raw) {
  let entries;
  try { entries = JSON.parse(raw); } catch { throw new Error('LEDGER_MCP_GRANTS 需要 JSON 数组。'); }
  if (!Array.isArray(entries) || !entries.length) throw new Error('至少需要一项月报授权映射。');
  const grants = new Map();
  for (const entry of entries) {
    if (!entry || !BINDING_KEYS.every(key => text(entry[key])) || Object.keys(entry).length !== BINDING_KEYS.length
      || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(entry.grantId)
      || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(entry.workspaceId)
      || !PERIOD_PATTERN.test(entry.period) || grants.has(entry.grantId)) {
      throw new Error('LEDGER_MCP_GRANTS 月报授权映射无效或授权 ID 重复。');
    }
    grants.set(entry.grantId, entry);
  }
  return grants;
}

// client_secret_basic encodes each field separately (RFC 6749 §2.3.1).
function basicAuth(id, secret) {
  if (!text(id) || !text(secret)) throw new Error('需要提供内省客户端 ID 和密钥。');
  const encode = value => new URLSearchParams({ x: value }).toString().slice(2);
  return 'Basic ' + Buffer.from(encode(id) + ':' + encode(secret)).toString('base64');
}

async function readClaims(response) {
  if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    await response.body?.cancel();
    throw new Error('Introspection rejected');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > 65_536) throw new Error('Introspection response too large');
    chunks.push(chunk);
  }
  const claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (typeof claims?.active !== 'boolean') throw new Error('Bad introspection response');
  return claims;
}

function validAccessToken(claims, issuer, resource, now) {
  const audience = Array.isArray(claims.aud) && claims.aud.length === 1 ? claims.aud[0] : claims.aud;
  return claims.active && claims.iss === issuer && audience === resource
    && typeof claims.token_type === 'string' && claims.token_type.toLowerCase() === 'bearer'
    && (claims.token_use === undefined || claims.token_use === 'access') && claims.cnf === undefined
    && Number.isSafeInteger(claims.exp) && claims.exp > now
    && [claims.nbf, claims.iat].every(time => time === undefined || (Number.isSafeInteger(time) && time <= now));
}

// RFC 7662 resource server. Only the configured issuer may vouch for an identity.
// No local bearer, workspace ID or grant secret is supplied to the issuer.
export function createRemoteAuthorization({ env, fetchImpl = fetch, now = Date.now }) {
  const resource = endpoint(env.LEDGER_MCP_URL, 'LEDGER_MCP_URL');
  if (resource.pathname !== '/mcp') throw new Error('LEDGER_MCP_URL 路径须为 /mcp。');
  const issuer = endpoint(env.LEDGER_MCP_ISSUER, 'LEDGER_MCP_ISSUER');
  const introspect = endpoint(env.LEDGER_MCP_INTROSPECTION_URL, 'LEDGER_MCP_INTROSPECTION_URL');
  if (introspect.origin !== issuer.origin) throw new Error('内省端点必须与签发者同源。');
  const authorization = basicAuth(env.LEDGER_MCP_CLIENT_ID, env.LEDGER_MCP_CLIENT_SECRET);
  const grants = bindings(env.LEDGER_MCP_GRANTS);
  const metadata = {
    resource: resource.href,
    authorization_servers: [env.LEDGER_MCP_ISSUER],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
  };
  const challenge = 'Bearer resource_metadata="' + resource.origin + METADATA_PATH + '", scope="' + SCOPE + '"';

  async function authorize(header, localToken, signal) {
    const token = /^Bearer +([a-zA-Z0-9._~+/-]+=*)$/i.exec(header)?.[1];
    if (!token || token.length > 8192 || token === env.LEDGER_BOOTSTRAP_TOKEN || localToken(token)) {
      return { status: 401 };
    }
    let claims;
    try {
      claims = await readClaims(await fetchImpl(introspect.href, {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        headers: { authorization, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, token_type_hint: 'access_token' }),
      }));
    } catch {
      return { status: 503 };
    }
    if (!validAccessToken(claims, metadata.authorization_servers[0], resource.href, Math.floor(now() / 1000))) {
      return { status: 401 };
    }
    const binding = grants.get(claims.ledger_grant_id);
    if (claims.scope !== SCOPE || !binding || claims.client_id !== binding.clientId || claims.sub !== binding.sub) {
      return { status: 403 };
    }
    return { status: 200, binding };
  }

  return { resource, metadata, metadataPath: METADATA_PATH, challenge, authorize };
}
