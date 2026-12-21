'use strict';
// The watcher: what it does per state, pauses, overlap, logging, the timer.
// Timing is injected: no test waits for a clock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const session = require('../src/session.js');
const { createWatcher, watcherFor, connectAtStart } = require('../src/watcher.js');
const { tmpDir, writeJson, useFakeAdb } = require('./helpers.js');

const A = '192.0.2.50:5555';
const B = '192.0.2.51:5555';
const C = '192.0.2.52:5555';
const PREFIX = 'brickproof-adb: watcher: ';
const UNAUTHORIZED_HINT = "Confirm the debugging prompt on the device's screen; if it is not there, adb_connect asks again.";

const listing = (...rows) => `List of devices attached\n${rows.map(([s, st]) => `${s}\t${st}`).join('\n')}\n`;
const esc = s => s.replace(/\./g, '\\.');

function setup({ devices = [], known = [], rules = [], watcher = {} } = {}) {
  const state = tmpDir();
  const file = path.join(state, 'devices.json');
  if (known.length) writeJson(file, { devices: known.map(address => ({ address, key: `Box_${address.length}` })) });
  session.configure({ stateDir: state, devices, reconnectInterval: 60 });
  const fake = useFakeAdb(rules);
  const lines = [];
  const w = createWatcher({ intervalMs: 60000, settleMs: 0, sleep: async () => {}, log: l => lines.push(l), ...watcher });
  const calls = () => fake.log().map(a => a.join(' '));
  return { state, file, fake, lines, w, calls };
}

test('not listed: adb connect, then one adb devices; a reconnect that worked is one line', async () => {
  const { w, lines, calls } = setup({ known: [A], rules: [
    { match: '^devices$', once: true, stdout: listing() },
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  assert.equal(await w.tick(), true);
  assert.deepEqual(calls(), ['devices', `connect ${A}`, 'devices']);
  assert.deepEqual(lines, [`${PREFIX}reconnected ${A}`]);
});

test('device, authorizing, connecting: nothing, and no line', async () => {
  const { w, lines, calls } = setup({ known: [A, B, C], rules: [
    { match: '^devices$', stdout: listing([A, 'device'], [B, 'authorizing'], [C, 'connecting']) },
  ] });
  await w.tick();
  assert.deepEqual(calls(), ['devices']);
  assert.deepEqual(lines, []);
});

test('offline: adb disconnect, then adb connect', async () => {
  const { w, lines, calls } = setup({ known: [A], rules: [
    { match: '^devices$', once: true, stdout: listing([A, 'offline']) },
    { match: `^disconnect ${esc(A)}$`, stdout: `disconnected ${A}\n` },
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  await w.tick();
  assert.deepEqual(calls(), ['devices', `disconnect ${A}`, `connect ${A}`, 'devices']);
  assert.deepEqual(lines, [`${PREFIX}reconnected ${A}`]);
});

const saveTiming = over => {
  const saved = { ...session.CONNECT_TIMING };
  Object.assign(session.CONNECT_TIMING, over);
  return () => Object.assign(session.CONNECT_TIMING, saved);
};
const UNAUTH = addr => `${PREFIX}${addr} is unauthorized: not retried until the device allows this computer, adb_connect or a restart`;

test('unauthorized after a connect: paused, still looked at but not connected, shown by adb_devices, resumed by adb_connect', async () => {
  const { w, lines, calls, fake } = setup({ known: [A], rules: [
    { match: '^devices$', once: true, stdout: listing() },
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', once: true, stdout: listing([A, 'unauthorized']) },
    { match: '^devices$', once: true, stdout: listing([A, 'unauthorized']) },
    { match: '^devices -l$', stdout: 'List of devices attached\n' },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  await w.tick();
  assert.deepEqual(lines, [UNAUTH(A)]);
  assert.equal(session.pausedReason(A), 'unauthorized');

  fake.clearLog();
  await w.tick();
  assert.deepEqual(calls(), ['devices'], 'a paused address is looked at, not connected');
  assert.equal(session.pausedReason(A), 'unauthorized', 'still unauthorized: still paused');

  const d = await session.devices({});
  assert.match(d[0].text, new RegExp(`\\nKnown, not connected now: ${esc(A)} \\(paused: unauthorized\\) \\(adb_connect reconnects`));

  const restore = saveTiming({ pollMs: 1, unauthorizedMs: 0 });
  try { await session.connect({ host: A }); } finally { restore(); }
  assert.equal(session.pausedReason(A), null);
  fake.clearLog();
  await w.tick();
  assert.deepEqual(calls(), ['devices']);
  assert.equal(lines.length, 1);
});

test('a pause ends by itself once adb lists the address as device; the next time it is missing it is reconnected', async () => {
  const { w, lines, calls, fake } = setup({ known: [A], rules: [
    { match: '^devices$', once: true, stdout: listing() },
    { match: `^connect ${esc(A)}$`, once: true, stdout: `connected to ${A}\n` },
    { match: '^devices$', once: true, stdout: listing([A, 'unauthorized']) },
    // The user allowed this computer on the screen.
    { match: '^devices$', once: true, stdout: listing([A, 'device']) },
    // The TV rebooted.
    { match: '^devices$', once: true, stdout: listing() },
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  await w.tick();
  assert.equal(session.pausedReason(A), 'unauthorized');
  await w.tick();
  assert.equal(session.pausedReason(A), null);
  fake.clearLog();
  await w.tick();
  assert.deepEqual(calls(), ['devices', `connect ${A}`, 'devices']);
  assert.deepEqual(lines, [UNAUTH(A), `${PREFIX}${A} is connected again: watching it again`, `${PREFIX}reconnected ${A}`]);
});

test('D1: adb_disconnect without host pauses the remembered and the devices-setting addresses; adb_connect or any connect ends it', async () => {
  const { w, lines, calls, fake } = setup({ devices: ['192.0.2.51'], known: [A], rules: [
    { match: '^disconnect$', stdout: '' },
    { match: '^devices -l$', stdout: 'List of devices attached\n' },
    { match: '^devices$', once: true, stdout: listing() },
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', once: true, stdout: listing([A, 'device']) },
    { match: '^devices$', once: true, stdout: listing([A, 'device']) },
    { match: '^devices$', stdout: listing([A, 'device'], [B, 'device']) },
  ] });
  const r = await session.disconnect({});
  assert.equal(r[0].text, 'Disconnected\n' +
    'The 1 remembered address is kept but not reconnected in the background until adb_connect or a restart of the server; adb_disconnect with host forgets one.\n' +
    'The 1 address of the devices setting is not reconnected in the background until adb_connect or a restart of the server.');
  assert.equal(session.pausedReason(A), 'adb_disconnect');
  assert.equal(session.pausedReason(B), 'adb_disconnect');
  assert.match((await session.devices({}))[0].text,
    /\nKnown, not connected now: 192\.0\.2\.50:5555 \(paused: adb_disconnect\), 192\.0\.2\.51:5555 \(devices setting\) \(paused: adb_disconnect\) \(adb_connect/);
  fake.clearLog();
  await w.tick();
  assert.deepEqual(calls(), ['devices'], 'everything paused: looked at, nothing connected');

  const restore = saveTiming({ pollMs: 1 });
  try { await session.connect({ host: A }); } finally { restore(); }
  assert.equal(session.pausedReason(A), null, 'adb_connect resumes that address');
  assert.equal(session.pausedReason(B), 'adb_disconnect', 'and only that one');
  fake.clearLog();
  await w.tick();
  assert.deepEqual(calls(), ['devices'], 'B stays paused: no connect');
  assert.deepEqual(lines, []);

  await w.tick();
  assert.equal(session.pausedReason(B), null, 'B connected by other means: the pause ends');
  assert.deepEqual(lines, [`${PREFIX}${B} is connected again: watching it again`]);
});

test('a pause set after the round listed the devices is not ended by that listing', async () => {
  let disconnectNow = true;
  const { w, lines, calls } = setup({ known: [A], rules: [
    { match: '^disconnect$', stdout: '' },
    // Round 1: taken before adb_disconnect.
    { match: '^devices$', once: true, stdout: listing([A, 'device']) },
    // Round 2: disconnected.
    { match: '^devices$', once: true, stdout: listing() },
    // Round 3: connected again by other means.
    { match: '^devices$', stdout: listing([A, 'device']) },
  ], watcher: {
    listDevices: async () => {
      const listed = await session.deviceStates();
      if (disconnectNow) { disconnectNow = false; await session.disconnect({}); }
      return listed;
    },
  } });
  await w.tick();
  assert.equal(session.pausedReason(A), 'adb_disconnect', 'the stale listing does not end the newer pause');
  assert.deepEqual(lines, []);
  await w.tick();
  assert.equal(session.pausedReason(A), 'adb_disconnect', 'not listed: still paused');
  await w.tick();
  assert.equal(session.pausedReason(A), null, 'a later listing shows it as device: the pause ends');
  assert.deepEqual(lines, [`${PREFIX}${A} is connected again: watching it again`]);
  assert.deepEqual(calls().filter(c => c.startsWith('connect')), [], 'never connected by the watcher');
});

test('D1: adb_disconnect host= of a devices-setting address pauses it; devices.json is not touched', async () => {
  const { w, calls, fake, file } = setup({ devices: ['192.0.2.51'], rules: [
    { match: '^disconnect 192\\.0\\.2\\.51$', stdout: 'disconnected 192.0.2.51\n' },
    { match: '^devices$', stdout: listing() },
  ] });
  const r = await session.disconnect({ host: '192.0.2.51' });
  assert.equal(r[0].text, `disconnected 192.0.2.51\n${B} comes from the devices setting: not reconnected in the background until adb_connect or a restart of the server.`);
  assert.equal(session.pausedReason(B), 'adb_disconnect');
  assert.equal(fs.existsSync(file), false);
  fake.clearLog();
  await w.tick();
  assert.deepEqual(calls(), ['devices'], 'no connect');
});

test('connects at start: one left unauthorized is paused when the watcher runs; adb_connect itself never pauses', async () => {
  const rules = [
    { match: `^connect ${esc(A)}$`, stdout: `failed to authenticate to ${A}\nconnected to ${A}\n` },
    { match: `^connect ${esc(B)}$`, stdout: `connected to ${B}\n` },
    { match: '^devices$', stdout: listing([A, 'unauthorized'], [B, 'device']) },
  ];
  const restore = saveTiming({ pollMs: 1, unauthorizedMs: 0 });
  try {
    setup({ devices: ['192.0.2.51'], known: [A], rules });
    const out = [];
    await connectAtStart({ pauseUnauthorized: true, log: l => out.push(l) });
    assert.deepEqual(out, [
      `brickproof-adb: adb connect ${B}: connected to ${B}`,
      `brickproof-adb: adb connect ${A} failed (adb_connect can retry): failed to authenticate to ${A}`,
      UNAUTH(A),
    ]);
    assert.equal(session.pausedReason(A), 'unauthorized');
    assert.equal(session.pausedReason(B), null);

    setup({ known: [A], rules });
    await connectAtStart({ pauseUnauthorized: false, log: () => {} });
    assert.equal(session.pausedReason(A), null, 'no watcher: nothing to pause');

    await assert.rejects(session.connect({ host: A }), /unauthorized/);
    assert.equal(session.pausedReason(A), null, 'the tool: the user is looking at the screen');
  } finally {
    restore();
  }
});

test('texts with the watcher off (reconnect_interval 0) stay as before', async () => {
  const state = tmpDir();
  session.configure({ stateDir: state, devices: ['192.0.2.51'], reconnectInterval: 0 });
  useFakeAdb([
    { match: '^connect ', stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
    { match: '^disconnect$', stdout: '' },
    { match: '^disconnect 192\\.0\\.2\\.51$', stdout: 'disconnected 192.0.2.51\n' },
  ]);
  assert.equal((await session.connect({ host: A }))[0].text, `connected to ${A}\nRemembered ${A}: the server reconnects it when it starts.`);
  assert.equal((await session.disconnect({}))[0].text, 'Disconnected\nThe 1 remembered address is kept: adb_disconnect with host forgets one.');
  assert.equal((await session.disconnect({ host: '192.0.2.51' }))[0].text, 'disconnected 192.0.2.51');
});

test('with the watcher on, a newly remembered address says the server keeps it connected', async () => {
  setup({ rules: [
    { match: '^connect ', stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  assert.equal((await session.connect({ host: A }))[0].text, `connected to ${A}\nRemembered ${A}: the server keeps it connected.`);
});

test('a round that outlasts the interval: the next round is skipped, not queued', async () => {
  let release, reached;
  const gate = new Promise(r => (release = r));
  const atSleep = new Promise(r => (reached = r));
  let fire = null;
  const { w, calls } = setup({ known: [A], rules: [
    { match: '^devices$', once: true, stdout: listing() },
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ], watcher: {
    sleep: () => { reached(); return gate; },
    timers: { setInterval: f => { fire = f; return { unref() {} }; }, clearInterval() {} },
  } });
  w.start();
  const first = w.tick();
  await atSleep;
  assert.equal(await w.tick(), false, 'still running: skipped');
  fire();
  release();
  assert.equal(await first, true);
  assert.deepEqual(calls(), ['devices', `connect ${A}`, 'devices'], 'one round only');
});

test('reconnect_interval 0: no watcher; otherwise one that is not started yet', () => {
  assert.equal(watcherFor({ reconnect_interval: 0 }), null);
  assert.equal(watcherFor({}), null);
  const w = watcherFor({ reconnect_interval: 60 });
  assert.ok(w);
  assert.equal(w.started, false);
});

test('the devices setting and devices.json together, each address once', async () => {
  const { w, calls } = setup({ devices: ['192.0.2.50', B], known: [A, C], rules: [
    { match: '^devices$', once: true, stdout: listing() },
    { match: '^connect ', stdout: 'connected\n' },
    { match: '^devices$', stdout: listing([A, 'device'], [B, 'device'], [C, 'device']) },
  ] });
  assert.deepEqual(session.watched(), [A, B, C]);
  await w.tick();
  assert.deepEqual(calls().filter(c => c.startsWith('connect ')), [`connect ${A}`, `connect ${B}`, `connect ${C}`]);
});

test('a failure is logged when a streak starts and once when it ends', async () => {
  const fail = { match: `^connect ${esc(A)}$`, once: true, stdout: `failed to connect to '${A}': Connection refused\n` };
  const none = { match: '^devices$', once: true, stdout: listing() };
  const { w, lines } = setup({ known: [A], rules: [
    none, none, none, none, fail, fail, fail,
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  for (let i = 0; i < 4; i++) await w.tick();
  await w.tick();
  assert.deepEqual(lines, [
    `${PREFIX}reconnect ${A} failed (failed to connect to '${A}': Connection refused): retrying every 60 s, the next line when that changes`,
    `${PREFIX}reconnected ${A} after 3 failed attempts`,
  ]);
});

test('a streak that ends without the watcher, and a failing adb devices: one line each way', async () => {
  const { w, lines, fake } = setup({ known: [A], rules: [] });
  for (let i = 0; i < 3; i++) await w.tick();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^brickproof-adb: watcher: adb devices failed \(fake adb: no rule for: devices\): retrying every 60 s/);
  fake.rules([
    { match: '^devices$', stdout: listing() },
    { match: `^connect ${esc(A)}$`, stdout: 'cannot connect\n' },
  ]);
  await w.tick();
  await w.tick();
  fake.rules([{ match: '^devices$', stdout: listing([A, 'device']) }]);
  await w.tick();
  await w.tick();
  assert.deepEqual(lines.slice(1), [
    `${PREFIX}adb devices works again after 3 failed attempts`,
    `${PREFIX}reconnect ${A} failed (cannot connect): retrying every 60 s, the next line when that changes`,
    `${PREFIX}${A} is connected again after 2 failed attempts`,
  ]);
});

test('the watcher never writes devices.json', async () => {
  const { w, file } = setup({ known: [A, B], rules: [
    { match: '^devices$', once: true, stdout: listing([B, 'offline']) },
    { match: '^disconnect ', stdout: '' },
    { match: '^connect ', stdout: 'connected\n' },
    { match: '^devices$', stdout: listing([A, 'device'], [B, 'unauthorized']) },
  ] });
  const before = fs.readFileSync(file);
  const mtime = fs.statSync(file).mtimeMs;
  for (let i = 0; i < 3; i++) await w.tick();
  assert.ok(fs.readFileSync(file).equals(before), 'byte-identical');
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(session.pausedReason(B), 'unauthorized');
});

test('the timer: one interval of reconnect_interval, unref()\'d, cleared by stop()', () => {
  let handle = null, ms = null, cleared = null;
  const w = createWatcher({ intervalMs: 60000, log: () => {}, timers: {
    setInterval: (f, t) => { ms = t; handle = setInterval(f, t); return handle; },
    clearInterval: h => { cleared = h; clearInterval(h); },
  } });
  w.start();
  w.start();
  assert.equal(ms, 60000);
  assert.equal(handle.hasRef(), false, 'does not keep the process alive');
  assert.equal(w.started, true);
  w.stop();
  assert.equal(cleared, handle);
  assert.equal(w.started, false);
});

test('listed pauses: unauthorized is marked once and listing does not change pause or saved state', async () => {
  const raw = `List of devices attached\n${A}\tunauthorized transport_id:1\n`;
  const { file, calls } = setup({ known: [A], rules: [{ match: '^devices -l$', stdout: raw }] });
  session.pause(A, 'unauthorized');
  const mark = session.pauseMark();
  const before = fs.readFileSync(file), mtime = fs.statSync(file).mtimeMs;
  const out = (await session.devices({}))[0].text;
  assert.equal(out, raw.trim() + ' (paused: unauthorized)\n' + UNAUTHORIZED_HINT);
  assert.equal(out.includes('Known, not connected now:'), false);
  assert.equal(session.pausedReason(A), 'unauthorized');
  assert.equal(session.pausedBefore(A, mark), true, 'not cleared or replaced by another pause');
  assert.ok(fs.readFileSync(file).equals(before));
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.deepEqual(calls(), ['devices -l']);
});

test('listed pauses: offline after adb_disconnect is marked once without changing the pause', async () => {
  const raw = `List of devices attached\n${A}\toffline transport_id:1\n`;
  const { fake, calls } = setup({ known: [A], rules: [
    { match: '^disconnect$', stdout: '' },
    { match: '^devices -l$', stdout: raw },
  ] });
  await session.disconnect({});
  const mark = session.pauseMark();
  fake.clearLog();
  const out = (await session.devices({}))[0].text;
  assert.equal(out, raw.trim() + ' (paused: adb_disconnect)');
  assert.equal(out.includes('Known, not connected now:'), false);
  assert.equal(session.pausedReason(A), 'adb_disconnect');
  assert.equal(session.pausedBefore(A, mark), true);
  assert.deepEqual(calls(), ['devices -l']);
});

test('listed pauses: device is unmarked and only a later watcher round ends its pause', async () => {
  const raw = listing([A, 'device']);
  const { w, calls } = setup({ known: [A], rules: [
    { match: '^devices -l$', stdout: raw },
    { match: '^devices$', stdout: raw },
  ] });
  session.pause(A, 'unauthorized');
  const mark = session.pauseMark();
  assert.equal((await session.devices({}))[0].text, raw.trim());
  assert.equal(session.pausedReason(A), 'unauthorized');
  assert.equal(session.pausedBefore(A, mark), true);
  assert.deepEqual(calls(), ['devices -l']);
  await w.tick();
  assert.equal(session.pausedReason(A), null);
  assert.deepEqual(calls(), ['devices -l', 'devices']);
});

test('listed pauses: with two devices only the paused line changes', async () => {
  const raw = `List of devices attached\n${A}\tunauthorized transport_id:1\n${B}   offline transport_id:2\n`;
  const { calls } = setup({ known: [A, B], rules: [{ match: '^devices -l$', stdout: raw }] });
  session.pause(A, 'unauthorized');
  const mark = session.pauseMark();
  assert.equal((await session.devices({}))[0].text,
    `List of devices attached\n${A}\tunauthorized transport_id:1 (paused: unauthorized)\n${B}   offline transport_id:2\n${UNAUTHORIZED_HINT}`);
  assert.equal(session.pausedReason(B), null, 'the read did not create a pause');
  assert.equal(session.pausedBefore(A, mark), true);
  assert.deepEqual(calls(), ['devices -l']);
});

test('listed pauses: other device states are marked, with idle addresses listed only once', async t => {
  for (const state of ['offline', 'authorizing', 'connecting', 'unauthorized']) await t.test(state, async () => {
    const raw = listing([A, state]);
    setup({ known: [A, B], devices: [A], rules: [{ match: '^devices -l$', stdout: raw }] });
    session.pause(A, 'adb_disconnect');
    session.pause(B, 'unauthorized');
    const mark = session.pauseMark();
    const out = (await session.devices({}))[0].text;
    assert.equal(out, raw.trim() + ' (paused: adb_disconnect)' +
      `\nKnown, not connected now: ${B} (paused: unauthorized) (adb_connect reconnects; off or a new address: adb_devices discover=true)`);
    assert.equal(out.split(A).length - 1, 1);
    assert.equal(out.split(B).length - 1, 1);
    assert.equal(session.pausedBefore(A, mark), true);
    assert.equal(session.pausedBefore(B, mark), true);
  });
});

test('listed pauses: existing same-device annotations stay unchanged', async () => {
  const raw = listing([A, 'device'], [B, 'device'], [C, 'unauthorized']);
  const props = '@@model@@\nBox\n@@serialno@@\nFAKE-BOX\n@@end@@\n';
  const { fake } = setup({ known: [A, B, C], rules: [
    { match: '^devices -l$', stdout: raw },
    { match: '^-s .* shell .*ro\\.serialno', stdout: props },
  ] });
  require('../src/apps.js')._identityCache.clear();
  const before = (await session.devices({}))[0].text;
  assert.match(before, new RegExp(`${esc(B)}\\tdevice  same device as ${esc(A)}`));
  session.pause(C, 'unauthorized');
  session.pause(B, 'adb_disconnect');
  const mark = session.pauseMark();
  fake.clearLog();
  const out = (await session.devices({}))[0].text;
  assert.equal(out, before + ' (paused: unauthorized)\n' + UNAUTHORIZED_HINT);
  assert.equal(session.pausedBefore(B, mark), true);
  assert.equal(session.pausedBefore(C, mark), true);
  assert.ok(!fake.log().some(a => a[0] === '-s' && a[1] === C));
});

test('unpaused listing with watcher off stays byte-identical, including CRLF and whitespace', async () => {
  const raw = `List of devices attached\r\n${A}\tunauthorized  transport_id:1\r\n${B}   offline transport_id:2\r\n`;
  session.configure({ reconnectInterval: 0 });
  const fake = useFakeAdb([{ match: '^devices -l$', stdout: raw }]);
  assert.equal((await session.devices({}))[0].text, raw.trim());
  assert.equal(session.pausedReason(A), null);
  assert.equal(session.pausedReason(B), null);
  assert.deepEqual(fake.log(), [['devices', '-l']]);
});

test('listed pauses: only marked CRLF lines change and devices-setting-only pauses are visible', async () => {
  const raw = `List of devices attached\r\n${A}\tunauthorized transport_id:1\r\n${B}   offline transport_id:2\r\n`;
  setup({ devices: [A, B], rules: [{ match: '^devices -l$', stdout: raw }] });
  session.pause(A, 'unauthorized');
  assert.equal((await session.devices({}))[0].text,
    `List of devices attached\r\n${A}\tunauthorized transport_id:1 (paused: unauthorized)\r\n${B}   offline transport_id:2\n${UNAUTHORIZED_HINT}`);
  assert.equal(session.pausedReason(B), null);
});

test('adb_connect retries an already-connected unauthorized transport once without forgetting or resuming it', async () => {
  const { fake, calls } = setup({ known: [A], rules: [
    { match: '^devices -l$', stdout: listing([A, 'unauthorized']) },
    { match: `^connect ${esc(A)}$`, stdout: `already connected to ${A}\n` },
    { match: `^disconnect ${esc(A)}$`, stdout: '' },
    { match: '^devices$', stdout: listing([A, 'unauthorized']) },
  ] });
  session.pause(A, 'unauthorized');
  const mark = session.pauseMark();
  await session.devices({});
  fake.clearLog();
  const restore = saveTiming({ unauthorizedMs: 0 });
  try {
    await assert.rejects(session.connect({ host: A }), e => e.unauthorized === true && e.message.startsWith(`already connected to ${A}\n`));
  } finally { restore(); }
  assert.deepEqual(calls(), [`connect ${A}`, 'devices', `disconnect ${A}`, `connect ${A}`, 'devices']);
  assert.equal(session.pausedReason(A), 'unauthorized');
  assert.equal(session.pausedBefore(A, mark), true);
});

test('adb_connect stale offline retry resumes only after device and tolerates a failed disconnect', async () => {
  require('../src/apps.js')._identityCache.clear();
  const { fake, calls, file } = setup({ known: [A], rules: [
    { match: `^connect ${esc(A)}$`, once: true, stdout: `already connected to ${A}\n` },
    { match: '^devices$', once: true, stdout: listing([A, 'offline']) },
    { match: `^disconnect ${esc(A)}$`, code: 1, stderr: 'error: transport closed\n' },
    { match: `^connect ${esc(A)}$`, stdout: `connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  session.pause(A, 'adb_disconnect');
  const before = fs.readFileSync(file);
  fake.clearLog();
  const out = await session.connect({ host: A });
  assert.equal(out[0].text, `connected to ${A}`);
  assert.equal(session.pausedReason(A), null);
  assert.ok(fs.readFileSync(file).equals(before));
  assert.deepEqual(calls().slice(0, 5), [`connect ${A}`, 'devices', `disconnect ${A}`, `connect ${A}`, 'devices']);
});

test('adb_connect leaves other states and fresh unauthorized connections alone', async t => {
  for (const [out, state] of [
    ['already connected', 'device'], ['already connected', 'authorizing'], ['already connected', 'connecting'],
    ['already connected', null], ['connected', 'unauthorized'],
  ]) await t.test(`${out}: ${state}`, async () => {
    const { calls } = setup({ known: [A], rules: [
      { match: `^connect ${esc(A)}$`, stdout: `${out} to ${A}\n` },
      { match: '^devices$', stdout: state ? listing([A, state]) : listing() },
    ] });
    const restore = saveTiming({ unauthorizedMs: 0, settlingPolls: 0 });
    try { await session.connect({ host: A }).catch(e => { assert.equal(e.unauthorized, true); }); }
    finally { restore(); }
    assert.ok(!calls().some(c => c.startsWith('disconnect')));
    assert.equal(calls().filter(c => c.startsWith('connect')).length, 1);
  });
});

test('adb_connect lets transient unauthorized settle to device without a disconnect', async t => {
  const { calls } = setup({ known: [A], rules: [
    { match: `^connect ${esc(A)}$`, stdout: `already connected to ${A}\n` },
    { match: '^devices$', once: true, stdout: listing([A, 'unauthorized']) },
    { match: '^devices$', stdout: listing([A, 'device']) },
  ] });
  const restore = saveTiming({ unauthorizedMs: 600000, pollMs: 1, now: () => 0, sleep: async () => {} });
  t.mock.method(global, 'setTimeout', fn => { queueMicrotask(fn); return { unref() {} }; });
  try { await session.connect({ host: A }); } finally { restore(); }
  assert.deepEqual(calls().slice(0, 3), [`connect ${A}`, 'devices', 'devices']);
  assert.ok(!calls().some(c => c.startsWith('disconnect')));
});

test('adb_connect waits the unauthorized settling window before a single retry', async () => {
  const { calls, file } = setup({ known: [A], rules: [
    { match: `^connect ${esc(A)}$`, stdout: `already connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'unauthorized']) },
    { match: `^disconnect ${esc(A)}$`, stdout: '' },
  ] });
  const before = fs.readFileSync(file), mtime = fs.statSync(file).mtimeMs;
  session.pause(A, 'unauthorized');
  const mark = session.pauseMark();
  let now = 0;
  const sleeps = [];
  const restore = saveTiming({ unauthorizedMs: 2, pollMs: 1, now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; } });
  try { await assert.rejects(session.connect({ host: A }), e => e.unauthorized === true); }
  finally { restore(); }
  assert.deepEqual(calls(), [`connect ${A}`, 'devices', 'devices', 'devices', `disconnect ${A}`, `connect ${A}`, 'devices', 'devices', 'devices']);
  assert.deepEqual(sleeps, [1, 1, 1, 1]);
  assert.ok(fs.readFileSync(file).equals(before));
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  assert.equal(session.pausedBefore(A, mark), true);
});

test('adb_connect reports a failed retry without changing the remembered address or pause', async () => {
  const { calls, file } = setup({ known: [A], rules: [
    { match: `^connect ${esc(A)}$`, once: true, stdout: `already connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'offline']) },
    { match: `^disconnect ${esc(A)}$`, stdout: '' },
    { match: `^connect ${esc(A)}$`, stdout: 'failed to connect\n' },
  ] });
  const before = fs.readFileSync(file);
  session.pause(A, 'unauthorized');
  const mark = session.pauseMark();
  await assert.rejects(session.connect({ host: A }), /failed to connect/);
  assert.deepEqual(calls(), [`connect ${A}`, 'devices', `disconnect ${A}`, `connect ${A}`]);
  assert.ok(fs.readFileSync(file).equals(before));
  assert.equal(session.pausedBefore(A, mark), true);
});

test('startup and watcher never take the manual stale-transport retry branch', async () => {
  const { calls, w } = setup({ known: [A], rules: [
    { match: `^connect ${esc(A)}$`, stdout: `already connected to ${A}\n` },
    { match: '^devices$', stdout: listing([A, 'unauthorized']) },
  ] });
  const restore = saveTiming({ unauthorizedMs: 0 });
  try { await connectAtStart({ pauseUnauthorized: true, log: () => {} }); }
  finally { restore(); }
  await w.tick();
  assert.deepEqual(calls(), [`connect ${A}`, 'devices', 'devices']);
  assert.equal(session.pausedReason(A), 'unauthorized');
});

test('listed unauthorized hint appears once and only for a marked listed line', async () => {
  const { fake } = setup({ known: [A, B, C], rules: [{ match: '^devices -l$', stdout: listing([A, 'unauthorized'], [B, 'unauthorized']) }] });
  session.pause(A, 'unauthorized'); session.pause(B, 'unauthorized'); session.pause(C, 'unauthorized');
  const out = (await session.devices({}))[0].text;
  assert.equal(out.split(UNAUTHORIZED_HINT).length - 1, 1);
  assert.ok(out.indexOf(UNAUTHORIZED_HINT) < out.indexOf('Known, not connected now:'));
  fake.rules([{ match: '^devices -l$', stdout: listing([A, 'device']) }]);
  assert.equal((await session.devices({}))[0].text.includes(UNAUTHORIZED_HINT), false);
});

test('discovery bypass remains unchanged and may report a paused address without its mark', async t => {
  setup({ known: [A] });
  session.pause(A, 'unauthorized');
  const mark = session.pauseMark();
  const D = require('../src/discover.js');
  const discover = D.discover;
  const stub = t.mock.method(D, 'discover', async options => discover({ ...options, deps: {
    startServer: async () => ({ started: false, ms: 0 }),
    mdns: async () => `List of discovered mdns services\nFAKE-BOX\t_adb._tcp\t${A}\n`,
    devices: async () => listing([A, 'unauthorized']),
    interfaces: {},
    probe: async () => ({ open: [], probed: 0, timedOut: false }),
    sleep: async () => {},
  } }));
  const out = (await session.devices({ discover: true }))[0].text;
  assert.equal(stub.mock.callCount(), 1);
  assert.deepEqual(stub.mock.calls[0].arguments, [{ scan: [] }]);
  assert.ok(out.includes(A));
  assert.equal(out.includes('paused:'), false);
  assert.equal(session.pausedBefore(A, mark), true);
});
