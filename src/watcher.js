'use strict';
/**
 * watcher.js — keeps the remembered devices and the devices of the settings
 * connected (reconnect_interval; 0 means no watcher).
 *
 * Every interval, for the addresses session.watched() returns: one
 * `adb devices`, then one address after another:
 *   device, authorizing, connecting → nothing;
 *   not listed                      → adb connect;
 *   offline                         → adb disconnect, then adb connect;
 *   unauthorized                    → nothing.
 * settleMs after a connect one more `adb devices` decides: unauthorized pauses
 * the address (every connect shows the device's debugging prompt), see
 * session.pause(). A paused address is never connected by the watcher; once
 * adb lists it as device again, by whatever means, the pause ends.
 *
 * The watcher never writes devices.json and never reads a device key: that
 * stays with adb_connect. A round still running when the next is due makes the
 * next one skip. A failure is logged when a streak of failures starts and once
 * when it ends; a round where nothing happened logs nothing.
 */

const { adb } = require('./adb.js');
const session = require('./session.js');

const ADB_CALL_MS = 10000;
const LEAVE = new Set(['device', 'authorizing', 'connecting']);
// The failure streak of `adb devices` itself.
const LISTING = 'adb devices';

const firstLine = s => String(s).trim().split(/\r?\n/)[0];
const attempts = n => `${n} failed attempt${n === 1 ? '' : 's'}`;

/**
 * A watcher with injected timing, so tests need no clock: intervalMs between
 * rounds, settleMs before the state after a connect is read, sleep(ms) and the
 * interval timer functions. listDevices is the `adb devices` of a round.
 */
function createWatcher({
  intervalMs,
  settleMs = session.CONNECT_TIMING.unauthorizedMs,
  log = line => process.stderr.write(line + '\n'),
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  timers = { setInterval, clearInterval },
  listDevices = session.deviceStates,
} = {}) {
  let timer = null;
  let running = false;
  const failing = new Map();     // address or LISTING -> failed attempts in a row
  const say = msg => log(`brickproof-adb: watcher: ${msg}`);
  const retry = `retrying every ${intervalMs / 1000} s, the next line when that changes`;

  function failed(key, what, why) {
    const n = failing.get(key) || 0;
    failing.set(key, n + 1);
    if (n === 0) say(`${what} failed (${firstLine(why)}): ${retry}`);
  }

  // Ends a streak; the number of failed attempts it had (0: none).
  function ended(key) {
    const n = failing.get(key) || 0;
    failing.delete(key);
    return n;
  }

  async function reconnect(addr, state) {
    const what = `reconnect ${addr}`;
    if (state === 'offline') await adb(['disconnect', addr], { timeout: ADB_CALL_MS }).catch(() => {});
    let out;
    try {
      out = (await adb(['connect', addr], { timeout: ADB_CALL_MS })).toString().trim();
    } catch (e) {
      return failed(addr, what, e.message);
    }
    if (session.CONNECT_FAILED_RE.test(out)) return failed(addr, what, out);
    await sleep(settleMs);
    let now;
    try {
      now = (await session.deviceStates()).get(addr) || null;
    } catch (e) {
      return failed(addr, what, e.message);
    }
    if (now === 'unauthorized') {
      ended(addr);
      session.pause(addr, 'unauthorized');
      return say(unauthorizedLine(addr));
    }
    if (now === 'device') {
      const n = ended(addr);
      return say(`reconnected ${addr}${n ? ` after ${attempts(n)}` : ''}`);
    }
    if (LEAVE.has(now)) return undefined;
    return failed(addr, what, `adb lists it as ${now || 'not connected'}`);
  }

  /** One round; false when the previous round is still running. */
  async function tick() {
    if (running) return false;
    running = true;
    try {
      const addrs = session.watched();
      for (const k of failing.keys()) if (k !== LISTING && !addrs.includes(k)) failing.delete(k);
      if (!addrs.length) return true;
      // Only a pause set before this listing may be ended by it: a pause set
      // while it runs (adb_disconnect) is newer than what it shows.
      const mark = session.pauseMark();
      let listed;
      try {
        listed = await listDevices();
      } catch (e) {
        failed(LISTING, LISTING, e.message);
        return true;
      }
      const n = ended(LISTING);
      if (n) say(`adb devices works again after ${attempts(n)}`);
      for (const addr of addrs) {
        const state = listed.get(addr) || null;
        if (session.pausedReason(addr)) {
          if (state === 'device' && session.pausedBefore(addr, mark)) {
            session.resume(addr);
            ended(addr);
            say(`${addr} is connected again: watching it again`);
          }
          continue;
        }
        if (LEAVE.has(state)) {
          const m = ended(addr);
          if (m && state === 'device') say(`${addr} is connected again after ${attempts(m)}`);
          continue;
        }
        if (state === 'unauthorized') continue;
        await reconnect(addr, state);
      }
      return true;
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = timers.setInterval(() => {
      tick().catch(e => say(`round failed: ${firstLine(e && e.message || e)}`));
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    timers.clearInterval(timer);
    timer = null;
  }

  return { tick, start, stop, get started() { return timer !== null; } };
}

function unauthorizedLine(addr) {
  return `${addr} is unauthorized: not retried until the device allows this computer, adb_connect or a restart`;
}

/** The watcher for the settings, not started; null when reconnect_interval is 0. */
function watcherFor(settings, opts = {}) {
  const s = Number(settings && settings.reconnect_interval) || 0;
  return s > 0 ? createWatcher({ intervalMs: s * 1000, ...opts }) : null;
}

/**
 * The connects at start, one address after another (session.connect(), so
 * a device that answers is remembered with its key). With pauseUnauthorized
 * (the watcher runs) an address left unauthorized is paused like the
 * watcher's own: the device shows its prompt once, not every round.
 */
async function connectAtStart({ pauseUnauthorized = false, log = line => process.stderr.write(line + '\n') } = {}) {
  for (const d of session.watched()) {
    try {
      const r = await session.connect({ host: d }, { retryStale: false });
      log(`brickproof-adb: adb connect ${d}: ${firstLine(r[0].text)}`);
    } catch (e) {
      log(`brickproof-adb: adb connect ${d} failed (adb_connect can retry): ${firstLine(e.message)}`);
      if (pauseUnauthorized && e.unauthorized) {
        session.pause(d, 'unauthorized');
        log(`brickproof-adb: watcher: ${unauthorizedLine(d)}`);
      }
    }
  }
}

module.exports = { createWatcher, watcherFor, connectAtStart };
