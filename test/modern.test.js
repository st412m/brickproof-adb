'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const { PassThrough } = require('stream');
const S = require('../src/server.js');
const H = require('../src/http.js');
const A = require('../src/adb.js');
const { serveStdio } = require('../src/stdio.js');
const { useFakeAdb, FAKE_ADB } = require('./helpers.js');
const { tmpDir } = require('./helpers.js');
const fs = require('fs');
const path = require('path');
const { VERSION } = require('../src/version.js');

const PV = 'io.modelcontextprotocol/protocolVersion';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const INFO = 'io.modelcontextprotocol/serverInfo';
const MODERN = '2026-07-28';
const TOKEN = crypto.randomBytes(32).toString('hex');
const INIT = { jsonrpc: '2.0', id: 100, method: 'initialize', params: { protocolVersion: '2025-06-18' } };

function request(method = 'tools/list', params = {}, id = 1) {
  return { jsonrpc: '2.0', id, method, params: { ...params, _meta: { [PV]: MODERN, [CAPS]: {} } } };
}

function headers(body) {
  const out = ['MCP-Protocol-Version', MODERN, 'Mcp-Method', String(body.method)];
  if (body.method === 'tools/call') out.push('Mcp-Name', typeof body.params.name === 'string' ? body.params.name : 'invalid');
  return out;
}

async function withServer(fn, { logRequests = false } = {}) {
  const logs = [], sockets = [];
  const server = http.createServer(H.createHttpHandler({ token: TOKEN, host: '127.0.0.1', logRequests, log: l => logs.push(l) }));
  server.on('request', req => sockets.push(req.socket));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const send = (body, extra = headers(body), options = {}) => new Promise((resolve, reject) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: `/private_${TOKEN}/mcp`, method: 'POST',
      headers: ['Host', '127.0.0.1', 'Accept', 'application/json', 'Content-Type', 'application/json',
        'Content-Length', String(Buffer.byteLength(raw)), ...extra], ...options }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(raw);
  });
  try { await fn(send, logs, sockets); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

async function stdio(bodies) {
  const input = new PassThrough(), output = new PassThrough();
  let text = '';
  output.on('data', chunk => { text += chunk; });
  const { closed } = serveStdio({ input, output });
  for (const body of bodies) input.write(JSON.stringify(body) + '\n');
  input.end();
  await closed;
  return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line)) : [];
}

function error(r, status, code, id = 1, match) {
  assert.equal(r.status, status);
  assert.equal(r.body.id, id);
  assert.equal(r.body.error?.code, code);
  if (match) assert.match(r.body.error.message, match);
}

function complete(result) {
  assert.equal(result.resultType, 'complete');
  assert.deepEqual(result._meta, { [INFO]: { name: 'brickproof-adb', version: VERSION } });
}

test('modern discover and list have complete results, identity and private zero-TTL caching', async () => {
  await withServer(async send => {
    const d = await send(request('server/discover'));
    assert.equal(d.status, 200);
    assert.deepEqual(d.body.result, { resultType: 'complete', _meta: { [INFO]: { name: 'brickproof-adb', version: VERSION } },
      supportedVersions: [MODERN], capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private' });
    const modern = await send(request());
    const legacy = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, []);
    complete(modern.body.result);
    assert.equal(modern.body.result.ttlMs, 0);
    assert.equal(modern.body.result.cacheScope, 'private');
    assert.equal(modern.body.result.tools.length, 17);
    assert.deepEqual(modern.body.result.tools, legacy.body.result.tools);
    assert.equal(Object.hasOwn(legacy.body.result, 'resultType'), false);
  });
});

test('modern classification uses metadata key presence, discover or one exact HTTP version', async t => {
  const cases = [
    ['metadata null version', { ...request(), params: { _meta: { [PV]: null } } }, [], 400, -32602],
    ['discover without params', { jsonrpc: '2.0', id: 1, method: 'server/discover' }, [], 400, -32602],
    ['header without params', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ['MCP-Protocol-Version', MODERN], 400, -32602],
    ['unknown header remains legacy', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ['MCP-Protocol-Version', '2099-01-01'], 400, -32600],
    ['repeated modern header without metadata remains legacy', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ['MCP-Protocol-Version', MODERN, 'mcp-protocol-version', MODERN], 400, -32600],
    ['array metadata without version remains legacy', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: [] } }, [], 200],
  ];
  await withServer(async send => {
    for (const [name, body, h, status, code] of cases) await t.test(name, async () => {
      const r = await send(body, h);
      assert.equal(r.status, status);
      if (code) assert.equal(r.body.error.code, code);
      else assert.equal(r.body.result.resultType, undefined);
    });
  });
});

test('modern notifications are ignored before every validation and never execute adb', async () => {
  const fake = useFakeAdb();
  await withServer(async send => {
    const body = request('tools/call', { name: 'adb_key', arguments: { key: 'HOME' } });
    delete body.id;
    body.method = null;
    body.params._meta[PV] = null;
    const r = await send(body, []);
    assert.equal(r.status, 202);
    assert.equal(r.text, '');
    const valid = request('tools/call', { name: 'adb_key', arguments: { key: 'HOME' } });
    delete valid.id;
    assert.equal((await send(valid)).status, 202);
    assert.deepEqual(await stdio([valid]), []);
    const cancelled = request('notifications/cancelled', { requestId: 99 });
    delete cancelled.id;
    assert.equal((await send(cancelled)).status, 202);
    assert.deepEqual(await stdio([cancelled]), []);
    assert.deepEqual(fake.log(), []);
  });
});

test('modern ID validation precedes method validation and preserves valid IDs', async t => {
  await withServer(async send => {
    for (const id of [null, true, false, 1.5, [], {}]) await t.test(JSON.stringify(id), async () => {
      const body = request(null, {}, id);
      error(await send(body, []), 400, -32600, null);
      const [r] = await stdio([body]);
      assert.equal(r.id, null);
      assert.equal(r.error.code, -32600);
    });
    for (const id of [0, -2, '', 'req-1']) {
      const r = await send(request('tools/list', {}, id));
      assert.equal(r.status, 200);
      assert.equal(r.body.id, id);
      complete(r.body.result);
    }
  });
});

test('modern method validation precedes params validation', async t => {
  await withServer(async send => {
    for (const method of [undefined, null, 3, true, {}, []]) await t.test(String(method), async () => {
      const body = request(method);
      if (method === undefined) delete body.method;
      body.params = { _meta: { [PV]: null } };
      error(await send(body, []), 400, -32600);
      assert.equal((await stdio([body]))[0].error.code, -32600);
    });
  });
});

test('modern params and version validation precede header validation', async t => {
  const cases = [];
  for (const params of [undefined, null, [], 'x', 1, true]) cases.push(['params ' + String(params), params, /params/]);
  for (const meta of [undefined, null, [], 'x', 1, true]) cases.push(['meta ' + String(meta), { _meta: meta }, /_meta/]);
  for (const version of [undefined, null, '', 1, true, [], {}]) cases.push(['version ' + String(version), { _meta: { [PV]: version } }, /io\.modelcontextprotocol\/protocolVersion/]);
  await withServer(async send => {
    for (const [name, params, match] of cases) await t.test(name, async () => {
      const body = { jsonrpc: '2.0', id: 1, method: 'server/discover', params };
      error(await send(body, []), 400, -32602, 1, match);
      assert.equal((await stdio([body]))[0].error.code, -32602);
    });
  });
});

test('modern header validation precedes version validation, with exact values and unique headers', async t => {
  const body = request('tools/call', { name: 'adb_key', arguments: {} });
  body.params._meta[PV] = '2099-01-01';
  const good = ['MCP-Protocol-Version', '2099-01-01', 'Mcp-Method', 'tools/call', 'Mcp-Name', 'adb_key'];
  const cases = [];
  for (let i = 0; i < good.length; i += 2) {
    cases.push([good[i] + ' missing', good.filter((_, n) => n !== i && n !== i + 1)]);
    cases.push([good[i] + ' repeated', [...good, good[i].toUpperCase(), good[i + 1]]]);
    const mismatch = good.slice(); mismatch[i + 1] = 'WRONG';
    cases.push([good[i] + ' mismatch', mismatch]);
  }
  const methodCase = good.slice(); methodCase[3] = 'TOOLS/CALL';
  const nameCase = good.slice(); nameCase[5] = 'ADB_KEY';
  cases.push(['method case', methodCase], ['name case', nameCase]);
  await withServer(async send => {
    for (const [name, h] of cases) await t.test(name, async () => {
      error(await send(body, h), 400, -32020, 1, /^Header mismatch:/);
    });
    error(await send(body, good), 400, -32022);
    const list = request();
    assert.equal((await send(list, ['mCp-PrOtOcOl-VeRsIoN', MODERN, 'mCP-mEtHoD', 'tools/list'])).status, 200);
  });
});

test('modern Mcp-Name strictly decodes canonical base64 and UTF-8 before comparison', async t => {
  const cases = [
    ['good', Buffer.from('adb_key').toString('base64'), 'adb_key', 200],
    ['non-ASCII', Buffer.from('tool_\u00e9').toString('base64'), 'tool_\u00e9', 200, -32602],
    ['bad alphabet', '!!!!', 'adb_key', 400, -32020],
    ['missing padding', 'YWRiX2tleQ', 'adb_key', 400, -32020],
    ['noncanonical pad bits', 'YWRiX2tleR==', 'adb_key', 400, -32020],
    ['invalid UTF-8', '/w==', '\ufffd', 400, -32020],
    ['decoded mismatch', Buffer.from('adb_tap').toString('base64'), 'adb_key', 400, -32020],
  ];
  useFakeAdb([{ match: '^shell input keyevent', stdout: '' }]);
  await withServer(async send => {
    for (const [name, encoded, tool, status, code] of cases) await t.test(name, async () => {
      const body = request('tools/call', { name: tool, arguments: { key: 'HOME' } });
      const h = headers(body); h[5] = `=?base64?${encoded}?=`;
      const r = await send(body, h);
      assert.equal(r.status, status);
      if (code) assert.equal(r.body.error.code, code);
      else { complete(r.body.result); assert.equal(r.body.result.isError, false); }
    });
  });
});

test('modern invalid name still requires one Mcp-Name, then returns invalid params at HTTP 200', async t => {
  const fake = useFakeAdb();
  await withServer(async send => {
    for (const name of [undefined, null, 1, true, {}, []]) await t.test(String(name), async () => {
      const body = request('tools/call', { name });
      const h = headers(body);
      error(await send(body, h.slice(0, 4)), 400, -32020);
      error(await send(body, [...h, 'Mcp-Name', 'invalid']), 400, -32020);
      error(await send(body, h), 200, -32602, 1, /name/);
      assert.equal((await stdio([body]))[0].error.code, -32602);
    });
    assert.deepEqual(fake.log(), []);
  });
});

test('modern unsupported version precedes client capabilities and clips requested values', async () => {
  await withServer(async send => {
    const body = request('no-such-method');
    const long = 'v'.repeat(90);
    body.params._meta[PV] = long;
    delete body.params._meta[CAPS];
    const r = await send(body, ['MCP-Protocol-Version', long, 'Mcp-Method', body.method]);
    error(r, 400, -32022);
    assert.deepEqual(r.body.error.data, { supported: [MODERN], requested: long.slice(0, 60) });
    assert.ok(!r.body.error.message.includes(long));
    const [s] = await stdio([body]);
    assert.deepEqual(s, r.body);
  });
});

test('modern client capabilities validation precedes method lookup', async t => {
  await withServer(async send => {
    for (const caps of [undefined, null, [], 'x', 1, true]) await t.test(String(caps), async () => {
      const body = request('no-such-method');
      body.params._meta[CAPS] = caps;
      error(await send(body), 400, -32602, 1, /io\.modelcontextprotocol\/clientCapabilities/);
      assert.equal((await stdio([body]))[0].error.code, -32602);
    });
  });
});

test('modern unsupported methods return 404, including initialize with metadata', async t => {
  await withServer(async send => {
    for (const method of ['initialize', 'ping', 'resources/list', 'prompts/list', 'roots/list', 'subscriptions/listen', 'no-such-method']) {
      await t.test(method, async () => {
        const body = request(method);
        error(await send(body), 404, -32601);
        assert.equal((await stdio([body]))[0].error.code, -32601);
      });
    }
    const long = 'm'.repeat(90);
    const r = await send(request(long));
    error(r, 404, -32601);
    assert.ok(r.body.error.message.includes(long.slice(0, 60)));
    assert.ok(!r.body.error.message.includes(long.slice(0, 61)));
  });
});

test('initialize with modern HTTP header and no metadata remains legacy', async () => {
  await withServer(async send => {
    const r = await send(INIT, ['MCP-Protocol-Version', MODERN]);
    assert.equal(r.status, 200);
    assert.equal(r.body.result.protocolVersion, '2025-06-18');
    assert.equal(r.body.result.resultType, undefined);
  });
});

test('modern tool parameter errors are JSON-RPC errors at HTTP 200, unknown legacy tool stays a tool error', async t => {
  const fake = useFakeAdb();
  await withServer(async send => {
    for (const args of [null, [], 1, true, 'x']) await t.test(String(args), async () => {
      const body = request('tools/call', { name: 'adb_key', arguments: args });
      error(await send(body), 200, -32602, 1, /arguments/);
      assert.equal((await stdio([body]))[0].error.code, -32602);
    });
    const body = request('tools/call', { name: 'not_a_tool' });
    error(await send(body), 200, -32602, 1, /Unknown tool: not_a_tool/);
    const legacy = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'not_a_tool' } };
    const r = await send(legacy, []);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.result, { content: [{ type: 'text', text: 'Error: Unknown tool: not_a_tool' }], isError: true });
    const long = 'n'.repeat(90);
    const e = await send(request('tools/call', { name: long }));
    assert.ok(e.body.error.message.includes(long.slice(0, 60)));
    assert.ok(!e.body.error.message.includes(long.slice(0, 61)));
    assert.deepEqual(fake.log(), []);
  });
});

test('modern calls share legacy tool content, failure text, notes and redacted tool logging', async () => {
  const logs = [];
  S.init({ log_requests: true }, { log: line => logs.push(line) });
  const fake = useFakeAdb([{ match: '^shell input keyevent', stdout: '' }]);
  try {
    await withServer(async send => {
      const call = request('tools/call', { name: 'adb_key', arguments: { key: 'HOME' } });
      const modern = await send(call);
      const legacy = await send({ ...call, params: { name: 'adb_key', arguments: { key: 'HOME' } } }, []);
      complete(modern.body.result);
      assert.equal(modern.body.result.isError, false);
      assert.deepEqual(modern.body.result.content, legacy.body.result.content);
      assert.equal(fake.log().length, 2);

      fake.rules([{ match: '^shell', stderr: "adb server version (40) doesn't match this client (41)\n" }]);
      const notedModern = await send(call);
      const notedLegacy = await send({ ...call, params: { name: 'adb_key', arguments: { key: 'HOME' } } }, []);
      assert.deepEqual(notedModern.body.result.content, notedLegacy.body.result.content);
      assert.match(notedModern.body.result.content.at(-1).text, /another adb/);

      const secret = 'typed test value';
      fake.rules([{ match: '^shell', code: 1, stderr: `error: closed while typing ${secret}\n` }]);
      const params = { name: 'adb_text', arguments: { text: secret } };
      const failed = await send(request('tools/call', params));
      const old = await send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, []);
      assert.equal(failed.body.result.isError, true);
      complete(failed.body.result);
      assert.deepEqual(failed.body.result.content, old.body.result.content);
      assert.equal(failed.body.result.content[0].text, 'Error: error: closed while typing <secret>');
      const line = logs.find(l => l.includes('adb_text'));
      assert.match(line, /"text":"<16 chars>".*ERROR: error: closed while typing <secret>/);
      assert.ok(!JSON.stringify(logs).includes(secret));

      fake.rules([{ match: '^pair ', code: 1, stderr: 'error: pairing 482913 failed\n' }]);
      const paired = await send(request('tools/call', { name: 'adb_pair', arguments: { host: '192.0.2.5:37000', code: '482913' } }));
      assert.equal(paired.body.result.isError, true);
      assert.ok(!JSON.stringify(paired).includes('482913'));
      assert.match(logs.find(l => l.includes('adb_pair')), /"code":"\*\*\*".*<secret>/);
      assert.ok(!JSON.stringify(logs).includes('482913'));
    });
  } finally { S.init({}); A.useTestRunner(process.execPath, [FAKE_ADB]); }
});

test('modern batches are rejected atomically on HTTP and stdio without invoking fake adb', async t => {
  const fake = useFakeAdb([{ match: '^shell input keyevent', stdout: '' }]);
  const legacyCall = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'adb_key', arguments: { key: 'HOME' } } };
  const cases = [
    ['metadata element', [legacyCall, request()], []],
    ['discover element', [legacyCall, { jsonrpc: '2.0', id: 1, method: 'server/discover' }], []],
    ['header only', [legacyCall], ['MCP-Protocol-Version', MODERN]],
    ['metadata beats initialize', [legacyCall, INIT, request()], []],
    ['empty modern batch', [], ['MCP-Protocol-Version', MODERN]],
  ];
  await withServer(async send => {
    for (const [name, batch, h] of cases) await t.test(name, async () => {
      const r = await send(batch, h);
      error(r, 400, -32600, null);
      assert.equal(r.body.error.message, 'Invalid Request: protocol 2026-07-28 takes one request per POST, not a batch');
      assert.deepEqual(fake.log(), []);
    });
    for (const [name, batch] of cases.filter(([name]) => name !== 'header only' && name !== 'empty modern batch')) {
      await t.test('stdio ' + name, async () => {
        const [r] = await stdio([batch]);
        assert.equal(r.id, null);
        assert.equal(r.error.code, -32600);
        assert.equal(r.error.message, 'Invalid Request: protocol 2026-07-28 takes one request, not a batch');
        assert.deepEqual(fake.log(), []);
      });
    }
    const legacy = await send([INIT, { jsonrpc: '2.0', id: 2, method: 'tools/list' }], ['MCP-Protocol-Version', MODERN]);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.body.length, 2);
    assert.equal(legacy.body[1].result.resultType, undefined);
    const s = await stdio([[{ jsonrpc: '2.0', id: 3, method: 'ping' }]]);
    assert.deepEqual(s, [[{ jsonrpc: '2.0', id: 3, result: {} }]]);
  });
});

test('stdio modern discover, list, call and refused ping coexist with a later legacy initialize', async () => {
  const fake = useFakeAdb([{ match: '^shell input keyevent', stdout: '' }]);
  const replies = await stdio([request('server/discover', {}, 1), request('tools/list', {}, 2),
    request('tools/call', { name: 'adb_key', arguments: { key: 'HOME' } }, 3), request('ping', {}, 4), INIT]);
  const byId = Object.fromEntries(replies.map(r => [r.id, r]));
  complete(byId[1].result);
  complete(byId[2].result);
  complete(byId[3].result);
  assert.equal(byId[3].result.isError, false);
  assert.equal(byId[4].error.code, -32601);
  assert.equal(byId[100].result.protocolVersion, '2025-06-18');
  assert.equal(byId[100].result.resultType, undefined);
  assert.equal(fake.log().length, 1);
});

test('modern and legacy alternate on one kept-alive HTTP connection without protocol state', async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    await withServer(async (send, logs, sockets) => {
      for (const body of [request(), INIT, request('server/discover'), { jsonrpc: '2.0', id: 3, method: 'ping' }, request()]) {
        const modern = body.params?._meta !== undefined;
        const r = await send(body, modern ? headers(body) : [], { agent });
        assert.equal(r.status, 200);
        assert.equal(r.body.result.resultType, modern ? 'complete' : undefined);
      }
      assert.equal(new Set(sockets).size, 1);
    });
  } finally { agent.destroy(); }
});

test('modern HTTP errors log only their code; legacy log notes are unchanged and logging stays optional', async () => {
  await withServer(async (send, logs) => {
    error(await send(request(), []), 400, -32020);
    error(await send(request('ping')), 404, -32601);
    error(await send(request('tools/call', { name: 'not_a_tool' })), 200, -32602);
    const legacy = await send({ jsonrpc: '2.0', id: 1, method: 'unknown-legacy' }, []);
    assert.equal(legacy.status, 200);
    assert.equal(logs.length, 4);
    assert.match(logs[0], / \(-32020\)$/);
    assert.match(logs[1], / \(-32601\)$/);
    assert.match(logs[2], / \(-32602\)$/);
    assert.ok(!logs[3].includes('(-32601)'));
    assert.ok(!logs.join('\n').includes('not_a_tool'));
  }, { logRequests: true });
  await withServer(async (send, logs) => {
    await send(request(), []);
    assert.deepEqual(logs, []);
    const r = await send(request());
    assert.match(r.headers['access-control-allow-headers'], /mcp-method, mcp-name/);
    for (const method of ['GET', 'DELETE']) {
      const r = await send(request(), [], { method });
      assert.equal(r.status, 405);
    }
  });
});

test('legacy cancelled and unknown notifications have no HTTP response body', async () => {
  await withServer(async send => {
    for (const method of ['notifications/cancelled', 'notifications/x']) {
      const r = await send({ jsonrpc: '2.0', method, params: { requestId: 7 } }, []);
      assert.equal(r.status, 202);
      assert.equal(r.text, '');
    }
  });
});

test('legacy cancelled and unknown notifications produce no stdio messages', async () => {
  assert.deepEqual(await stdio([
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } },
    { jsonrpc: '2.0', method: 'notifications/x' },
    { jsonrpc: '2.0', id: 8, method: 'ping' },
  ]), [{ jsonrpc: '2.0', id: 8, result: {} }]);
});

test('legacy HTTP batches omit notifications and keep an empty array when all are notifications', async () => {
  const notifications = [
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } },
    { jsonrpc: '2.0', method: 'notifications/x' },
  ];
  await withServer(async send => {
    const mixed = await send([...notifications, { jsonrpc: '2.0', id: 8, method: 'ping' }], []);
    assert.equal(mixed.status, 200);
    assert.deepEqual(mixed.body, [{ jsonrpc: '2.0', id: 8, result: {} }]);
    const only = await send(notifications, []);
    assert.equal(only.status, 200);
    assert.equal(only.text, '[]');
  });
});

test('legacy stdio batches omit notifications and emit nothing when all are notifications', async () => {
  const notifications = [
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } },
    { jsonrpc: '2.0', method: 'notifications/x' },
  ];
  assert.deepEqual(await stdio([[...notifications, { jsonrpc: '2.0', id: 8, method: 'ping' }], notifications]),
    [[{ jsonrpc: '2.0', id: 8, result: {} }]]);
});

test('legacy cancelled and unknown notifications carrying an id still get method-not-found', async () => {
  await withServer(async send => {
    for (const method of ['notifications/cancelled', 'notifications/x']) {
      for (const id of [1, null, 'note']) {
        const body = { jsonrpc: '2.0', id, method };
        const expected = { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
        const r = await send(body, []);
        assert.equal(r.status, 200);
        assert.deepEqual(r.body, expected);
        assert.deepEqual(await stdio([body]), [expected]);
      }
    }
  });
});

test('legacy calls and lists without id still execute; only a notifications/ string is ignored', async () => {
  const fake = useFakeAdb([{ match: '^shell input keyevent', stdout: '' }]);
  await withServer(async send => {
    const list = { jsonrpc: '2.0', method: 'tools/list' };
    const call = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'adb_key', arguments: { key: 'HOME' } } };
    const listed = await send(list, []);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.result.tools.length, 17);
    const called = await send(call, []);
    assert.equal(called.status, 200);
    assert.ok(Array.isArray(called.body.result.content));
    const replies = await stdio([list, call]);
    assert.equal(replies.length, 2);
    assert.equal(replies.find(r => r.result.tools).result.tools.length, 17);
    assert.deepEqual(replies.find(r => r.result.content).result, called.body.result);
    assert.deepEqual(fake.log(), [['shell', 'input keyevent KEYCODE_HOME'], ['shell', 'input keyevent KEYCODE_HOME']]);
    for (const method of [null, 3, ['notifications/x'], 'notifications', 'notificationsX/x']) {
      const body = { jsonrpc: '2.0', method };
      const r = await send(body, []);
      assert.equal(r.status, 200);
      assert.equal(r.body.error.code, -32601);
      assert.equal((await stdio([body]))[0].error.code, -32601);
    }
  });
});

test('removed adb_uninstall returns a migration error with runtime setting hints in both eras and transports', async () => {
  const prefix = 'adb_uninstall was removed: use adb_app action=uninstall (needs the server option allow_uninstall)';
  for (const hint of [undefined, 'turn on allow_uninstall in the app options in Home Assistant']) {
    S.init({}, { hints: hint ? { allow_uninstall: hint } : {} });
    const fake = useFakeAdb();
    const expectedHint = hint || 'run `brickproof-adb set allow_uninstall on` and restart the server';
    const legacy = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'adb_uninstall', arguments: { package: 'com.example.app', keep_data: true } } };
    const modern = request('tools/call', legacy.params);
    await withServer(async send => {
      const old = await send(legacy, []);
      assert.equal(old.status, 200);
      assert.equal(old.body.result.isError, true);
      assert.ok(old.body.result.content[0].text.startsWith('Error: ' + prefix));
      assert.ok(old.body.result.content[0].text.includes(expectedHint));
      const newer = await send(modern);
      error(newer, 200, -32602);
      assert.ok(newer.body.error.message.startsWith(prefix));
      assert.ok(newer.body.error.message.includes(expectedHint));
      const messages = await stdio([legacy, { ...modern, id: 2 }]);
      assert.deepEqual(messages.find(m => m.id === 1), old.body);
      assert.deepEqual(messages.find(m => m.id === 2), { ...newer.body, id: 2 });
    });
    assert.deepEqual(fake.log(), []);
  }
  S.init({});
});

test('allow_uninstall off blocks uninstall commands through every tool except explicitly enabled adb_shell', async () => {
  const root = tmpDir();
  const host = path.join(root, 'payload.txt');
  fs.writeFileSync(host, 'test');
  S.init({ allow_uninstall: false, allow_shell: false, file_roots: [root] });
  const fake = useFakeAdb([{ match: '.', stdout: '' }]);
  const session = require('../src/session.js');
  const saved = { ...session.CONNECT_TIMING };
  session.CONNECT_TIMING.settlingPolls = 0;
  const args = { serial: '192.0.2.50:5555', host: '192.0.2.50:5555', text: 'test', key: 'HOME', code: '123456',
    command: 'pm uninstall --user 0 com.example.app', action: 'uninstall', packages: ['com.example.app'], package: 'com.example.app',
    dry_run: false, verify: false, max_steps: 1, x: 1, y: 1, x1: 1, y1: 1, x2: 2, y2: 2,
    host_path: host, device_path: '/sdcard/Download/payload.txt' };
  const uninstallCommands = () => fake.log().filter(a => a.includes('uninstall') || a.some(v => /\bpm uninstall\b/.test(v)));
  try {
    for (const name of [...S.TOOLS.map(t => t.name), 'adb_uninstall']) {
      await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      assert.deepEqual(uninstallCommands(), [], name);
    }
    for (const action of ['disable', 'uninstall']) {
      const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'adb_app', arguments: { ...args, action, mode: 'uninstall' } } });
      assert.equal(r.result.isError, true);
      assert.match(r.result.content[0].text, /allow_uninstall is off/);
    }
    for (const intent_action of ['android.intent.action.DELETE', 'android.intent.action.UNINSTALL_PACKAGE',
      'android.intent.action.delete', 'AnDrOiD.InTeNt.AcTiOn.UnInStAlL_PaCkAgE']) {
      const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'adb_app', arguments: { action: 'launch', intent_action, uri: 'package:com.example.app', serial: args.serial } } });
      assert.equal(r.result.isError, true, intent_action);
      assert.match(r.result.content[0].text, /allow_uninstall is off/);
    }
    assert.ok(!fake.log().some(a => a.some(v => /am start.*(?:delete|uninstall_package)/i.test(v))), JSON.stringify(fake.log()));
    S.init({ allow_shell: true });
    A.useTestRunner(process.execPath, [FAKE_ADB]);
    const r = await S.handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'adb_shell', arguments: args } });
    assert.equal(r.result.isError, undefined);
    assert.equal(uninstallCommands().length, 1);
  } finally { Object.assign(session.CONNECT_TIMING, saved); S.init({}); }
});
