'use strict';
// The auth front and the transport behind it.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const S = require('../src/server.js');
const H = require('../src/http.js');

S.init({});

// Generated per run: a fixture, not a credential.
const TOKEN = crypto.randomBytes(32).toString('hex');
const WRONG = 'FAKE-wrong-token-0123456789abcdefghijk';
const logs = [];
let server, base, port;

test.before(async () => {
  // A localhost bind: Host/Origin checks on; log_requests on.
  server = http.createServer(H.createHttpHandler({ token: TOKEN, host: '127.0.0.1', logRequests: true, log: m => logs.push(m) }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
test.after(() => new Promise(r => server.close(r)));

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
const SECRET = () => `/private_${TOKEN}/mcp`;

async function rpc(p, body, headers = {}, method = 'POST') {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

// Raw request, so Host and Origin can be set.
function raw(p, { host, origin, body = INIT } = {}, onPort = port) {
  return new Promise((resolve, reject) => {
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (host) headers.host = host;
    if (origin) headers.origin = origin;
    const req = http.request({ host: '127.0.0.1', port: onPort, path: p, method: 'POST', headers }, res => {
      let text = '';
      res.on('data', c => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('authorize: secret path, Bearer on /mcp, everything else', () => {
  const req = (url, authorization) => ({ url, headers: authorization === undefined ? {} : { authorization } });
  assert.equal(H.authorize(req(`/private_${TOKEN}/mcp`), TOKEN), 'ok');
  assert.equal(H.authorize(req(`/private_${TOKEN}/mcp?x=1`), TOKEN), 'ok');
  assert.equal(H.authorize(req(`/private_${TOKEN}x/mcp`), TOKEN), 'not_found');
  assert.equal(H.authorize(req('/mcp', `Bearer ${TOKEN}`), TOKEN), 'ok');
  assert.equal(H.authorize(req('/mcp', `bearer ${TOKEN}`), TOKEN), 'ok');
  assert.equal(H.authorize(req('/mcp', 'Bearer wrong'), TOKEN), 'unauthorized');
  assert.equal(H.authorize(req('/mcp', `Basic ${TOKEN}`), TOKEN), 'unauthorized');
  assert.equal(H.authorize(req('/mcp'), TOKEN), 'not_found', 'no header on /mcp: not found, not 401');
  assert.equal(H.authorize(req(`/private_${TOKEN}/mcp`, 'Bearer wrong'), TOKEN), 'ok', 'the path alone is enough');
  assert.equal(H.authorize(req('/'), TOKEN), 'not_found');
  assert.equal(H.authorize(req(`/private_${TOKEN}/other`), TOKEN), 'not_found');
  assert.equal(H.authorize(req(`/.well-known/oauth-protected-resource/private_${TOKEN}/mcp`), TOKEN), 'not_found');
});

test('wrong path: bare 404 without WWW-Authenticate', async () => {
  for (const p of ['/', '/mcp', '/private_nope/mcp', `/private_${TOKEN}/`, `/private_${TOKEN}`, '/sse', `/private_${TOKEN}mcp`]) {
    const r = await rpc(p, INIT);
    assert.equal(r.status, 404, p);
    assert.equal(r.text, '', p);
    assert.equal(r.headers.get('www-authenticate'), null, p);
  }
});

test('/.well-known/* is 404, so clients never start OAuth', async () => {
  for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/openid-configuration']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 404, p);
    assert.equal(res.headers.get('www-authenticate'), null, p);
    assert.equal(await res.text(), '', p);
  }
});

test('wrong Bearer: 401 only when the header was sent, no WWW-Authenticate', async () => {
  for (const h of [`Bearer ${WRONG}`, 'Bearer', `Basic ${TOKEN}`]) {
    const r = await rpc('/mcp', INIT, { authorization: h });
    assert.equal(r.status, 401, h);
    assert.equal(r.text, '');
    assert.equal(r.headers.get('www-authenticate'), null);
  }
});

test('secret path and Bearer both reach MCP; serverInfo is brickproof-adb', async () => {
  for (const [p, h] of [[SECRET(), {}], ['/mcp', { authorization: `Bearer ${TOKEN}` }]]) {
    const r = await rpc(p, INIT, h);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.result.serverInfo.name, 'brickproof-adb');
    assert.equal(r.json.result.serverInfo.version, require('../package.json').version);
    assert.equal(r.json.result.protocolVersion, '2025-06-18');
    assert.equal(r.headers.get('mcp-session-id'), null, 'no sessions');
    const l = await rpc(p, LIST, { ...h, 'mcp-protocol-version': '2025-06-18' });
    assert.equal(l.json.result.tools.length, 17);
  }
});

test('transport behind the front: GET 405, OPTIONS 204 with CORS, 406, Bad JSON, 202, batch', async () => {
  let r = await rpc(SECRET(), null, {}, 'GET');
  assert.equal(r.status, 405);
  assert.equal(r.headers.get('allow'), 'POST, OPTIONS');

  r = await rpc(SECRET(), null, {}, 'OPTIONS');
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal(r.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS, DELETE');
  assert.equal(r.headers.get('access-control-allow-headers'), 'Content-Type, Accept, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name');

  r = await rpc(SECRET(), LIST, { accept: 'text/html' });
  assert.equal(r.status, 406);
  assert.equal(r.text, '{"error":"Not Acceptable: Client must accept application/json or text/event-stream"}');

  r = await rpc(SECRET(), '{not json');
  assert.equal(r.status, 400);
  assert.equal(r.text, 'Bad JSON');

  r = await rpc(SECRET(), { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(r.status, 202);
  assert.equal(r.text, '');

  r = await rpc(SECRET(), [{ jsonrpc: '2.0', id: 7, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 8, method: 'nope' }]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, [{ jsonrpc: '2.0', id: 7, result: {} }, { jsonrpc: '2.0', id: 8, error: { code: -32601, message: 'Method not found: nope' } }]);
});

test('localhost bind: a foreign Host or Origin is refused with 403', async () => {
  const p = SECRET();
  assert.equal((await raw(p)).status, 200, 'local Host passes');
  assert.equal((await raw(p, { host: `localhost:${port}` })).status, 200);
  assert.equal((await raw(p, { host: `[::1]:${port}` })).status, 200);
  const h = await raw(p, { host: 'evil.example.com' });
  assert.equal(h.status, 403);
  assert.equal(h.text, '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Invalid Host: evil.example.com"},"id":null}');
  assert.equal((await raw(p, { host: 'localhost.evil.example.com' })).status, 403);
  const o = await raw(p, { origin: 'https://evil.example.com' });
  assert.equal(o.status, 403);
  assert.equal(o.text, '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Invalid Origin: evil.example.com"},"id":null}');
  assert.equal((await raw(p, { origin: 'null' })).status, 403);
  assert.equal((await raw(p, { origin: `http://localhost:${port}` })).status, 200);
  assert.equal((await raw('/nope', { host: 'evil.example.com' })).status, 404, 'a wrong path is still a bare 404');
});

test('non-local bind: no Host/Origin checks, the token alone protects', async () => {
  const open = http.createServer(H.createHttpHandler({ token: TOKEN, host: '0.0.0.0', log: () => {} }));
  await new Promise(r => open.listen(0, '127.0.0.1', r));
  try {
    const p2 = open.address().port;
    assert.equal((await raw(SECRET(), { host: 'mcp.example.com', origin: 'https://claude.ai' }, p2)).status, 200);
    assert.equal((await raw('/private_nope/mcp', { host: 'mcp.example.com' }, p2)).status, 404);
  } finally {
    await new Promise(r => open.close(r));
  }
  for (const h of ['127.0.0.1', 'localhost', '::1', 'LOCALHOST']) assert.equal(H.isLocalBind(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.0.2.10']) assert.equal(H.isLocalBind(h), false, h);
  assert.equal(H.bindNote(true), '');
  assert.equal(H.bindNote(false), ' — non-local bind: no Host/Origin checks, the token alone protects the server');
});

// A handler on its own port; returns [port, close].
async function listenWith(opts) {
  const srv = http.createServer(H.createHttpHandler({ token: TOKEN, log: () => {}, ...opts }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return [srv.address().port, () => new Promise(r => srv.close(r))];
}

test('allowed_hosts on a localhost bind: a listed name passes in Host and Origin, others still get 403', async () => {
  const [p2, close] = await listenWith({ host: '127.0.0.1', allowedHosts: ['Notes.Example.TS.net', '[2001:DB8:0::1]'] });
  try {
    const p = SECRET();
    assert.equal((await raw(p, { host: 'notes.example.ts.net' }, p2)).status, 200, 'listed name in Host');
    assert.equal((await raw(p, { host: 'NOTES.example.ts.net:443' }, p2)).status, 200, 'letter case and a port do not matter');
    assert.equal((await raw(p, { host: '[2001:db8::1]:8443' }, p2)).status, 200, 'IPv6, compared in its short form');
    assert.equal((await raw(p, { host: 'localhost', origin: 'https://notes.example.ts.net' }, p2)).status, 200, 'listed name in Origin');
    assert.equal((await raw(p, { host: 'notes.example.ts.net', origin: 'https://Notes.Example.ts.net:8443' }, p2)).status, 200);
    assert.equal((await raw(p, { host: `localhost:${p2}` }, p2)).status, 200, 'localhost still passes');
    const h = await raw(p, { host: 'evil.example.com' }, p2);
    assert.equal(h.status, 403);
    assert.equal(h.text, '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Invalid Host: evil.example.com"},"id":null}');
    assert.equal((await raw(p, { host: 'notes.example.ts.net.evil.example.com' }, p2)).status, 403, 'a name that only starts with a listed one');
    assert.equal((await raw(p, { host: 'notes.example.ts.net', origin: 'https://evil.example.com' }, p2)).status, 403, 'listed Host, foreign Origin');
    assert.equal((await raw('/private_nope/mcp', { host: 'notes.example.ts.net' }, p2)).status, 404, 'the token is still required');
  } finally {
    await close();
  }
  assert.deepEqual(H.allowedHostnames(['Notes.Example.TS.net', '[2001:DB8:0::1]']), ['notes.example.ts.net', '[2001:db8::1]']);
});

test('allowed_hosts on a non-local bind changes nothing: there are no checks to relax', async () => {
  const [p2, close] = await listenWith({ host: '0.0.0.0', allowedHosts: ['notes.example.ts.net'] });
  try {
    assert.equal((await raw(SECRET(), { host: 'evil.example.com', origin: 'https://evil.example.com' }, p2)).status, 200);
    assert.equal((await raw('/private_nope/mcp', { host: 'notes.example.ts.net' }, p2)).status, 404);
  } finally {
    await close();
  }
});

test('log lines: never the token; log_requests masks it in the path', async () => {
  logs.length = 0;
  await rpc('/mcp', INIT, { authorization: `Bearer ${WRONG}` });
  await rpc(SECRET(), INIT, { 'user-agent': 'ua-test' });
  await rpc('/mcp', INIT, { authorization: `Bearer ${TOKEN}` });
  await rpc(`/private_${WRONG}/mcp`, INIT);
  await new Promise(r => setTimeout(r, 50));
  assert.ok(logs.includes('brickproof-adb: http POST 401 (wrong bearer token)'), logs.join('\n'));
  for (const l of logs) {
    assert.ok(!l.includes(TOKEN), l);
    assert.ok(!l.includes(WRONG), l);
  }
  const req = logs.filter(l => l.startsWith('[req] '));
  assert.equal(req.length, 4, logs.join('\n'));
  assert.match(req[0], /^\[req\] \d{4}-\d\d-\d\dT[\d:.]+Z \S+ POST \/mcp -> 401 0B pv=- ua="[^"]*" \(unauthorized\)$/);
  assert.match(req[1], /^\[req\] \S+ \S+ POST \/private_\*\*\*\/mcp -> 200 \d+B pv=- ua="ua-test"$/);
  assert.match(req[2], /^\[req\] \S+ \S+ POST \/mcp -> 200 \d+B pv=- ua="[^"]*"$/);
  assert.match(req[3], /^\[req\] \S+ \S+ POST \/private_\*\*\*\/mcp -> 404 0B pv=- ua="[^"]*" \(not found\)$/);
});

test('without log_requests only refusals are logged, without paths', async () => {
  const quiet = [];
  const srv = http.createServer(H.createHttpHandler({ token: TOKEN, log: m => quiet.push(m) }));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const u = `http://127.0.0.1:${srv.address().port}`;
    await fetch(u + SECRET(), { method: 'POST', headers: { accept: 'application/json' }, body: JSON.stringify(INIT) });
    await fetch(u + '/nope', { method: 'POST', body: '{}' });
    await fetch(u + '/mcp', { method: 'POST', headers: { authorization: `Bearer ${WRONG}` }, body: '{}' });
  } finally {
    await new Promise(r => srv.close(r));
  }
  assert.deepEqual(quiet, ['brickproof-adb: http POST 401 (wrong bearer token)']);
});

// Body limit ---------------------------------------------------------------------

const MiB = 1024 * 1024;
const LIST_TEXT = JSON.stringify(LIST);
const padded = n => LIST_TEXT + ' '.repeat(n - LIST_TEXT.length);
const TOO_LARGE = `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Request body too large (limit ${MiB} bytes)."}}`;

// The whole body is sent; resolves once the response has ended and the
// connection has closed. A socket error rejects.
function post(p, body, { headers = {}, chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers };
    if (!chunked) h['content-length'] = String(Buffer.byteLength(body));
    let out = null, closed = false;
    const done = () => { if (out && closed) resolve(out); };
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', agent: false, headers: h }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => (text += c));
      res.on('end', () => { out = { status: res.statusCode, headers: res.headers, text }; done(); });
    });
    req.on('error', reject);
    req.on('close', () => { closed = true; done(); });
    if (chunked) {
      const buf = Buffer.from(body);
      for (let i = 0; i < buf.length; i += 64 * 1024) req.write(buf.subarray(i, i + 64 * 1024));
    } else {
      req.write(body);
    }
    req.end();
  });
}

// Headers only, with the given Content-Length and no body: resolves with the
// response, then drops the connection.
function declare(p, length, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', agent: false, headers: {
      'content-type': 'application/json', accept: 'application/json', 'content-length': String(length), ...headers,
    } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => (text += c));
      res.on('end', () => { resolve({ status: res.statusCode, headers: res.headers, text }); req.destroy(); });
    });
    req.on('error', e => { if (e.code !== 'ECONNRESET') reject(e); });
    req.flushHeaders();
  });
}

test('the body limit is 1 MiB', () => {
  assert.equal(H.MAX_BODY_BYTES, MiB);
});

test('a body of exactly 1 MiB gets a normal answer', async () => {
  const r = await post(SECRET(), padded(MiB));
  assert.equal(r.status, 200, r.text);
  assert.equal(JSON.parse(r.text).result.tools.length, 17);
});

test('1 MiB + 1: the client receives 413 with the JSON-RPC error, logged', async () => {
  const from = logs.length;
  const r = await post(SECRET(), padded(MiB + 1));
  assert.equal(r.status, 413);
  assert.equal(r.headers['content-type'], 'application/json');
  assert.equal(r.headers.connection, 'close');
  assert.equal(r.headers['access-control-allow-origin'], '*');
  assert.equal(r.text, TOO_LARGE);
  const added = logs.slice(from);
  assert.ok(added.includes('brickproof-adb: http POST 413 (body too large)'), added.join('\n'));
  assert.ok(added.some(l => /^\[req\] .* -> 413 \d+B .*\(too large\)$/.test(l)), added.join('\n'));
});

test('declared Content-Length far over the limit: 413 without reading the body', async () => {
  const r = await declare(SECRET(), 100 * MiB);
  assert.equal(r.status, 413);
  assert.equal(r.headers.connection, 'close');
  assert.equal(r.text, TOO_LARGE);
});

test('chunked body over the limit: 413', async () => {
  const r = await post('/mcp', padded(MiB + 64 * 1024), { headers: { authorization: `Bearer ${TOKEN}` }, chunked: true });
  assert.equal(r.status, 413);
  assert.equal(r.text, TOO_LARGE);
});

test('a big body with a wrong token: 401 / 404 as before, the body is never read', async () => {
  const from = logs.length;
  assert.equal((await declare('/mcp', 100 * MiB, { authorization: `Bearer ${WRONG}` })).status, 401);
  assert.equal((await declare(`/private_${WRONG}/mcp`, 100 * MiB)).status, 404);
  assert.equal((await declare('/mcp', 100 * MiB)).status, 404);
  // A sent body that fits the socket buffers, so the 401 arrives on every OS;
  // a larger unread one may meet a reset connection instead.
  assert.equal((await post('/mcp', padded(32 * 1024), { headers: { authorization: `Bearer ${WRONG}` } })).status, 401);
  const added = logs.slice(from);
  assert.ok(!added.some(l => /-> 413 |413 \(body too large\)/.test(l)), added.join('\n'));
});

test('a big body with a foreign Host: 403 as before, not 413', async () => {
  const r = await declare(SECRET(), 100 * MiB, { host: 'evil.example.com' });
  assert.equal(r.status, 403);
});

test('50 over-limit requests in a row: each one receives 413', async () => {
  const body = padded(MiB + 1);
  for (let i = 1; i <= 50; i++) {
    let r;
    try {
      r = await post(SECRET(), body);
    } catch (e) {
      assert.fail(`iteration ${i}: ${e.code || e.message}`);
    }
    assert.equal(r.status, 413, `iteration ${i}`);
    assert.equal(r.text, TOO_LARGE, `iteration ${i}`);
  }
});

test('an aborted request gets no answer and the server keeps serving', async () => {
  const { EventEmitter } = require('events');
  const req = Object.assign(new EventEmitter(), {
    method: 'POST', url: SECRET(), rawHeaders: [],
    headers: { host: '127.0.0.1', accept: 'application/json', 'content-length': '100' },
    socket: { remoteAddress: '127.0.0.1' }, pause() {},
  });
  const written = [];
  const res = Object.assign(new EventEmitter(), {
    headersSent: false, setHeader() {},
    writeHead(s) { written.push(s); }, end() { written.push('end'); },
  });
  H.createHttpHandler({ token: TOKEN, log: () => {} })(req, res);
  req.emit('data', Buffer.alloc(10));
  req.emit('aborted');
  req.emit('end');
  await new Promise(r => setImmediate(r));
  assert.deepEqual(written, []);

  await new Promise(resolve => {
    const c = http.request({ host: '127.0.0.1', port, path: SECRET(), method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', accept: 'application/json', 'content-length': '1000' } });
    c.on('error', () => {});
    c.on('close', resolve);
    c.write('{"jsonrpc":');
    c.flushHeaders();
    setImmediate(() => c.destroy());
  });
  const r = await post(SECRET(), LIST_TEXT);
  assert.equal(r.status, 200);
});

test('maskPath', () => {
  assert.equal(H.maskPath(`/private_${TOKEN}/mcp`), '/private_***/mcp');
  assert.equal(H.maskPath(`/private_${TOKEN}/mcp?x=/private_abc`), '/private_***/mcp?x=/private_***');
  assert.equal(H.maskPath('/x'.repeat(100)).length, 120);
});
