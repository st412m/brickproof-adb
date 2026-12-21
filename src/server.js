'use strict';
/**
 * brickproof-adb — the MCP dispatcher, shared by both transports (http.js,
 * stdio.js), plus the argument masking and error redaction of the tool log.
 *
 * init(settings) passes the settings to the tool modules once; no module reads
 * the environment itself. Every log line goes to stderr: in stdio mode stdout
 * belongs to the protocol.
 */

const { TOOLS, callTool, removedToolMessage } = require('./registry.js');
const { escapeInputText, sq, collectNotes } = require('./adb.js');
const { VERSION } = require('./version.js');
const { isUtf8 } = require('node:buffer');

let LOG_REQUESTS = false;
let logSink = line => process.stderr.write(line + '\n');

/**
 * Pass the settings (config.js loadConfig().settings) to the modules, with
 * the action texts of the settings refusals (config.settingHints) and the adb
 * found by platform-tools.js. The defaults of every module are the safe ones:
 * shell and uninstall off, no file roots, no store.
 */
function init(settings = {}, { log, hints = {}, adbPath, settingsFile = null } = {}) {
  require('./adb.js').configure({ adbPath: adbPath || settings.adb_path });
  require('./session.js').configure({
    allowShell: settings.allow_shell === true,
    shellHint: hints.allow_shell,
    stateDir: settings.state_dir || null,
    scanSubnets: settings.scan_subnets || [],
    devices: settings.devices || [],
    reconnectInterval: settings.reconnect_interval || 0,
  });
  require('./files.js').configure({ fileRoots: settings.file_roots || [], rootsHint: hints.file_roots,
    store: settings.store || null, stateDir: settings.state_dir || null, settingsFile });
  require('./apps.js').configure({
    allowShell: settings.allow_shell === true,
    allowUninstall: settings.allow_uninstall === true,
    store: settings.store || null,
    fileRoots: settings.file_roots || [],
    hints,
  });
  LOG_REQUESTS = settings.log_requests === true;
  if (log) logSink = log;
}

/**
 * Arguments are masked BEFORE the cut to 300 characters, so no secret
 * survives in a tail by luck of length. adb_shell.command is not masked: it is
 * an arbitrary administrator command with no fixed shape (the docs say so).
 */
function maskArgs(name, args) {
  const a = { ...(args || {}) };
  if (name === 'adb_text' && a.text !== undefined) a.text = `<${String(a.text).length} chars>`;
  if (name === 'adb_pair' && a.code !== undefined) a.code = '***';
  for (const k of Object.keys(a)) {
    if (/pass|secret|token/i.test(k)) a[k] = '***'; // a guard for future parameters
  }
  return a;
}

function fmtArgs(name, args) {
  try {
    const s = JSON.stringify(maskArgs(name, args));
    return s.length > 300 ? s.slice(0, 300) + '…' : s;
  } catch { return '(unserializable)'; }
}

/**
 * The second leak besides the arguments: free text of an error message (an
 * adb failure, a tool refusal) can carry the typed text or the pairing code.
 * Removed here: the text itself, its argument of `input text` (quoted with
 * sq() and bare) and its base64 form (the ADBKeyBoard broadcast). Values
 * shorter than 2 characters are left alone, or any one-letter match would cut
 * the message apart. Applied once, to the log line and to the text the client
 * gets alike.
 */
function redact(name, args, str) {
  if (!str) return str;
  let out = String(str);
  const wipe = secret => {
    if (secret === undefined || secret === null) return;
    const s = String(secret);
    if (s.length < 2) return;
    out = out.split(s).join('<secret>');
  };
  if (name === 'adb_text' && args && args.text !== undefined) {
    const t = String(args.text);
    wipe(t);
    wipe(sq(escapeInputText(t)));
    wipe(escapeInputText(t));
    wipe(Buffer.from(t, 'utf8').toString('base64'));
  }
  if (name === 'adb_pair' && args && args.code !== undefined) wipe(args.code);
  return out;
}

function fmtOutcome(content) {
  if (!Array.isArray(content) || !content.length) return 'ok';
  const c = content[0];
  if (c.type === 'image') return `image ${Math.round((c.data || '').length * 3 / 4 / 1024)}KB`;
  const len = (c.text || '').length;
  return `ok ${len}B`;
}

function logTool(name, args, t0, outcome) {
  if (!LOG_REQUESTS) return;
  logSink(`[tool] ${new Date().toISOString()} ${name} ${fmtArgs(name, args)} -> ${outcome} ${Date.now() - t0}ms`);
}

// The client's version is echoed when supported, otherwise the newest one.
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MODERN_PROTOCOL_VERSIONS = ['2026-07-28'];
const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function headerValues(rawHeaders, name) {
  const values = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i]).toLowerCase() === name) values.push(String(rawHeaders[i + 1]));
  }
  return values;
}

function hasModernHeader(rawHeaders) {
  const versions = headerValues(rawHeaders, 'mcp-protocol-version');
  return versions.length === 1 && versions[0] === MODERN_PROTOCOL_VERSIONS[0];
}

function isModernRequest(body, rawHeaders) {
  if (!isObject(body)) return false;
  return (isObject(body.params) && isObject(body.params._meta) && Object.hasOwn(body.params._meta, PROTOCOL_VERSION)) ||
    body.method === 'server/discover' ||
    (rawHeaders !== undefined && body.method !== 'initialize' && hasModernHeader(rawHeaders));
}

function modernBatchError(body, rawHeaders) {
  if (!Array.isArray(body)) return null;
  if (!body.some(r => isModernRequest(r)) &&
      !(rawHeaders !== undefined && hasModernHeader(rawHeaders) && !body.some(r => isObject(r) && r.method === 'initialize'))) return null;
  const transport = rawHeaders === undefined ? '' : ' per POST';
  return { jsonrpc: '2.0', id: null, error: { code: -32600,
    message: `Invalid Request: protocol 2026-07-28 takes one request${transport}, not a batch` } };
}

function decodeHeaderValue(value) {
  if (!value.startsWith('=?base64?') || !value.endsWith('?=')) return value;
  const encoded = value.slice(9, -2);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded || !isUtf8(bytes)) return null;
  return bytes.toString('utf8');
}

function modernHeaderMismatch(body, rawHeaders) {
  const expected = [
    ['MCP-Protocol-Version', body.params._meta[PROTOCOL_VERSION]],
    ['Mcp-Method', body.method],
  ];
  if (body.method === 'tools/call') expected.push(['Mcp-Name', body.params.name]);
  for (const [name, value] of expected) {
    const values = headerValues(rawHeaders, name.toLowerCase());
    if (values.length !== 1) return `Header mismatch: ${name} must appear exactly once`;
    const decoded = name === 'Mcp-Name' ? decodeHeaderValue(values[0]) : values[0];
    if (decoded === null || (typeof value === 'string' && decoded !== value)) return `Header mismatch: ${name} does not match the body`;
  }
  return null;
}

function clipped(value) {
  return String(value).slice(0, 60);
}

async function handleModernRequest(body, rawHeaders) {
  if (!Object.hasOwn(body, 'id')) return { status: 202, response: null };
  const { id, method, params } = body;
  const fail = (status, code, message, data, errorId = id) => ({ status, response: {
    jsonrpc: '2.0', id: errorId, error: { code, message, ...(data === undefined ? {} : { data }) },
  } });
  if (typeof id !== 'string' && !Number.isInteger(id))
    return fail(400, -32600, 'Invalid Request: id must be a string or integer', undefined, null);
  if (typeof method !== 'string') return fail(400, -32600, 'Invalid Request: method must be a string');
  if (!isObject(params)) return fail(400, -32602, 'Invalid params: params must be an object');
  if (!isObject(params._meta)) return fail(400, -32602, 'Invalid params: params._meta must be an object');
  const version = params._meta[PROTOCOL_VERSION];
  if (typeof version !== 'string' || !version.length)
    return fail(400, -32602, `Invalid params: ${PROTOCOL_VERSION} must be a non-empty string`);
  if (rawHeaders !== undefined) {
    const mismatch = modernHeaderMismatch(body, rawHeaders);
    if (mismatch) return fail(400, -32020, mismatch);
  }
  if (!MODERN_PROTOCOL_VERSIONS.includes(version))
    return fail(400, -32022, 'Unsupported protocol version', { supported: MODERN_PROTOCOL_VERSIONS, requested: clipped(version) });
  if (!isObject(params._meta[CLIENT_CAPABILITIES]))
    return fail(400, -32602, `Invalid params: ${CLIENT_CAPABILITIES} must be an object`);

  const complete = result => ({ status: 200, response: { jsonrpc: '2.0', id, result: {
    resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'brickproof-adb', version: VERSION } },
    ...result,
  } } });
  if (method === 'server/discover') return complete({ supportedVersions: MODERN_PROTOCOL_VERSIONS,
    capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private' });
  if (method === 'tools/list') return complete({ tools: TOOLS, ttlMs: 0, cacheScope: 'private' });
  if (method === 'tools/call') {
    if (typeof params.name !== 'string') return fail(200, -32602, 'Invalid params: name must be a string');
    if (Object.hasOwn(params, 'arguments') && !isObject(params.arguments))
      return fail(200, -32602, 'Invalid params: arguments must be an object');
    if (!TOOLS.some(tool => tool.name === params.name)) return fail(200, -32602, removedToolMessage(params.name) || `Unknown tool: ${clipped(params.name)}`);
    return complete({ isError: false, ...await executeTool(params) });
  }
  return fail(404, -32601, `Method not found: ${clipped(method)}`);
}

async function executeTool(params) {
  const t0 = Date.now();
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  try {
    const { value: content, notes } = await collectNotes(() => callTool(name, args));
    // No structuredContent: the tools declare no outputSchema.
    const out = notes.length ? [...content, { type: 'text', text: notes.join('\n') }] : content;
    logTool(name, args, t0, fmtOutcome(out));
    return { content: out };
  } catch (e) {
    // One redaction for the log line and the client text alike.
    const notes = e.adbNotes && e.adbNotes.length ? `\n${e.adbNotes.join('\n')}` : '';
    const msg = redact(name, args, e.message) + notes;
    logTool(name, args, t0, `ERROR: ${msg}`);
    return { content: [{ type: 'text', text: `Error: ${msg}` }], isError: true };
  }
}

function negotiateProtocolVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
}

async function handleMcpRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: each request must be a JSON object' } };
  if (isModernRequest(body)) return (await handleModernRequest(body)).response;
  const { id, method, params } = body;
  if (!Object.hasOwn(body, 'id') && typeof method === 'string' && method.startsWith('notifications/')) return null;

  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: {
      protocolVersion: negotiateProtocolVersion(params && params.protocolVersion),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'brickproof-adb', version: VERSION }
    }};
  }

  if (method === 'notifications/initialized' || method === 'notifications/roots/list_changed') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };
  if (method === 'roots/list') return { jsonrpc: '2.0', id, result: { roots: [] } };

  if (method === 'tools/call') {
    return { jsonrpc: '2.0', id, result: await executeTool(params) };
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

module.exports = {
  init, TOOLS, handleMcpRequest,
  negotiateProtocolVersion, SUPPORTED_PROTOCOL_VERSIONS,
  MODERN_PROTOCOL_VERSIONS, isModernRequest, modernBatchError, handleModernRequest,
  fmtArgs, redact, maskArgs, fmtOutcome,
};
