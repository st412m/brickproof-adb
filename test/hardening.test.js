'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const P = require('../src/apps.js');
const F = require('../src/files.js');
const D = require('../src/device.js');
const S = require('../src/server.js');
const { repeatable } = require('../src/registry.js');
const { tmpDir, useFakeAdb } = require('./helpers.js');

const SERIAL = '192.0.2.50:5555';
const PKG = 'com.example.app', NEXT = 'com.example.next', LAST = 'com.example.last';
const HOME = 'com.example.home';
const ALL = [PKG, NEXT, LAST, HOME, 'android'];
const list = (all = ALL, disabled = [], system = []) => '@@all@@\n' + all.map(p => `package:${p}`).join('\n') +
  '\n@@system@@\n' + system.map(p => `package:${p}`).join('\n') + '\n@@disabled@@\n' +
  disabled.map(p => `package:${p}`).join('\n') + '\n@@end@@\n';
const NET = '@@uidmap@@\n@@tcp@@\nsl local_address rem_address st tx_queue rx_queue tr uid\n@@end@@\n';
const SERVING = '@@uidmap@@\npackage:com.example.app uid:10001\n@@tcp@@\n' +
  'sl local_address rem_address st tx_queue rx_queue tr uid\n' +
  '0: 00000000:1942 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10001 0 0\n' +
  '1: 00000000:1942 340200C0:AAAA 01 00000000:00000000 00:00000000 00000000 10001 0 0\n@@end@@\n';

function setup(t, rules = []) {
  let fake;
  t.after(() => t.diagnostic('fake adb received:\n' + (fake.log().map(a => a.join(' ')).join('\n') || '(none)')));
  const root = tmpDir();
  const store = path.join(root, 'store'), state = path.join(root, 'state'), settings = path.join(root, 'config.json');
  fs.mkdirSync(store); fs.mkdirSync(state); fs.writeFileSync(settings, '{}');
  S.init({ store, state_dir: state, file_roots: [root], allow_uninstall: true }, { settingsFile: settings });
  P._identityCache.clear();
  fake = useFakeAdb([
    ...rules,
    { match: 'getprop ro\\.build\\.version\\.sdk', stdout: '@@sdk@@\n28\n@@model@@\nBox\n@@end@@\n' },
    { match: 'getprop ro\\.serialno', stdout: '@@model@@\nBox\n@@serialno@@\nFAKE-HARDENING\n@@end@@\n' },
    { match: 'pm list packages -d', stdout: list() },
    { match: '/proc/net/tcp', stdout: NET },
    { match: 'cmd package resolve-activity.*category\\.HOME', stdout: HOME + '/.Home\n' },
    { match: 'dumpsys account', stdout: 'Accounts:\n' },
    { match: 'pm path', stdout: 'package:/data/app/base.apk\n' },
    { match: '.', stdout: '' },
  ]);
  const calls = () => fake.log().map(a => a.join(' '));
  return { root, store, state, settings, fake, calls, dir: path.join(store, 'Box_FAKE-HARDENING') };
}

test('stop and backup ambiguous dry_run values preview without stopping or saving', async t => {
  for (const action of ['stop', 'backup']) for (const value of ['yes', '1', 1, 0, 'nope', [], {}, [true], ['false']]) {
    await t.test(`${action}: ${JSON.stringify(value)}`, async t => {
      const { calls, store } = setup(t);
      assert.equal(repeatable('adb_app', { action, dry_run: value }), true);
      const out = (await P.adbApp({ action, serial: SERIAL, packages: [PKG], dry_run: value }))[0].text;
      assert.match(out, /dry_run/);
      assert.ok(!calls().some(c => /am force-stop|pm path|\bpull\b/.test(c)));
      assert.deepEqual(fs.readdirSync(store), []);
    });
  }
});

test('launch intent gate handles case, invalid whitespace and the runtime setting hint', async t => {
  const { calls } = setup(t);
  P.configure({ hints: { allow_uninstall: 'turn on allow_uninstall in the test settings' } });
  for (const action of ['android.intent.action.DELETE', 'android.intent.action.UNINSTALL_PACKAGE',
    'android.intent.action.delete', 'ANDROID.INTENT.ACTION.UNINSTALL_PACKAGE']) {
    await assert.rejects(P.adbApp({ action: 'launch', serial: SERIAL, intent_action: action, uri: 'package:' + PKG }),
      /allow_uninstall is off.*turn on allow_uninstall in the test settings/);
    for (const spaced of [' ' + action, action + ' ']) await assert.rejects(
      P.adbApp({ action: 'launch', serial: SERIAL, intent_action: spaced, uri: 'package:' + PKG }), /does not match/);
  }
  await assert.rejects(P.adbApp({ action: 'launch', serial: SERIAL, intent_action: 'android.intent.action.call' }), /allow_shell is off/);
  assert.ok(!calls().some(c => /am start/.test(c)));
  P.configure({ allowUninstall: true });
  await P.adbApp({ action: 'launch', serial: SERIAL, intent_action: 'android.intent.action.DELETE', uri: 'package:' + PKG });
  assert.ok(calls().some(c => /am start.*android.intent.action.DELETE/.test(c)));
});

test('pull protects store/state/settings and push protects state/settings even in allowed roots', async t => {
  const { store, state, settings, calls, root } = setup(t);
  const backup = path.join(store, 'backup.apk'); fs.writeFileSync(backup, 'APK');
  const token = path.join(state, 'token'); fs.writeFileSync(token, 'TOKEN');
  const args = { serial: SERIAL, device_path: '/sdcard/test' };
  for (const host_path of [store, backup, path.join(store, 'missing', 'state.json'), state, token, settings]) {
    await assert.rejects(F.pull({ ...args, host_path }), /host_path.*(?:store|state_dir|settings file)/);
  }
  for (const host_path of [token, settings]) await assert.rejects(F.push({ ...args, host_path }), /host_path.*(?:state_dir|settings file)/);
  assert.deepEqual(calls(), []);
  assert.equal(fs.existsSync(path.join(store, 'missing')), false);
  await F.push({ ...args, host_path: backup });
  await F.install({ serial: SERIAL, apk_path: backup, dry_run: false });
  await F.pull({ ...args, host_path: path.join(root, 'public.txt') });
  assert.ok(calls().some(c => /\bpush\b/.test(c)));
  assert.ok(calls().some(c => /\binstall -r/.test(c)));
  assert.ok(calls().some(c => /\bpull\b/.test(c)));
  assert.equal(fs.readFileSync(token, 'utf8'), 'TOKEN');
  assert.equal(fs.readFileSync(settings, 'utf8'), '{}');
});

test('protected host paths resolve junctions and missing tails; nested file_roots give a named refusal', async t => {
  const { root, store, state, settings, calls } = setup(t);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(store, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(F.pull({ serial: SERIAL, device_path: '/sdcard/a', host_path: path.join(alias, 'new', 'x') }), /store/);
  const stateAlias = path.join(root, 'state-alias');
  fs.symlinkSync(state, stateAlias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(F.push({ serial: SERIAL, device_path: '/sdcard/a', host_path: path.join(stateAlias, 'token') }), /state_dir/);
  const configAlias = path.join(root, 'config-alias');
  fs.symlinkSync(root, configAlias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(F.pull({ serial: SERIAL, device_path: '/sdcard/a', host_path: path.join(configAlias, path.basename(settings)) }), /settings file/);
  for (const protectedRoot of [store, state]) {
    F.configure({ fileRoots: [protectedRoot], store, stateDir: state, settingsFile: settings });
    await assert.rejects(F.pull({ serial: SERIAL, device_path: '/sdcard/a', host_path: path.join(protectedRoot, 'x') }),
      new RegExp(protectedRoot === store ? 'store' : 'state_dir'));
  }
  assert.deepEqual(calls(), []);
});

test('directory copies cannot include a protected child through a permitted ancestor', async t => {
  const { root, calls } = setup(t);
  await assert.rejects(F.pull({ serial: SERIAL, device_path: '/sdcard/config.json', host_path: root }), /protected.*(?:directory|settings file)/);
  await assert.rejects(F.push({ serial: SERIAL, device_path: '/sdcard/copy', host_path: root }), /protected.*(?:directory|settings file)/);
  assert.deepEqual(calls(), []);
});

test('force and force_network accept only explicit true and coerceBool remains unchanged', async t => {
  const A = require('../src/adb.js');
  assert.equal(A.coerceBool([true], false), true);
  for (const value of [[true], ['true'], 1, 'yes', {}, [], false, null, true, ' TRUE ']) {
    await t.test(JSON.stringify(value), async t => {
      const { calls } = setup(t, [{ match: '/proc/net/tcp', stdout: SERVING }]);
      const op = P.adbApp({ action: 'stop', serial: SERIAL, packages: [PKG], force_network: value });
      const explicit = value === true || value === ' TRUE ';
      if (explicit) await op; else await assert.rejects(op, /REFUSED/);
      assert.equal(calls().some(c => /am force-stop/.test(c)), explicit);
    });
  }
  for (const force of [[true], ['true'], true, ' TRUE ']) await t.test('backup override ' + JSON.stringify(force), async t => {
    const { calls } = setup(t);
    const op = P.adbApp({ action: 'uninstall', serial: SERIAL, packages: [PKG], dry_run: false, backup: false, canary: false, force });
    if (force === true || force === ' TRUE ') await op; else await assert.rejects(op, /requires force=true/);
    assert.equal(calls().some(c => /pm uninstall/.test(c)), force === true || force === ' TRUE ');
  });
});

test('package lists require all four markers and a nonempty all section before mutation', async t => {
  const broken = ['all', 'system', 'disabled', 'end'].map(k => list().replace('@@' + k + '@@', ''));
  broken.push(list([], [], []), '', '@@all@@\nerror\n@@system@@\n@@disabled@@\n@@end@@');
  for (const [i, stdout] of broken.entries()) await t.test('broken list ' + i, async t => {
    const { calls } = setup(t, [{ match: 'pm list packages -d', stdout }]);
    await assert.rejects(D.listPackages(SERIAL), /package list/i);
    await assert.rejects(P.adbApp({ action: 'disable', serial: SERIAL, packages: [PKG], dry_run: false }), /package list/i);
    assert.ok(!calls().some(c => /pm disable-user|pm uninstall/.test(c)));
  });
  await t.test('empty system and disabled are valid', async t => {
    setup(t); const pkgs = await D.listPackages(SERIAL);
    assert.equal(pkgs.disabled.size, 0); assert.equal(pkgs.system.size, 0); assert.ok(pkgs.all.includes(PKG));
    assert.equal(Object.hasOwn(D.splitMarked('@@disabled@@\n@@end@@'), 'disabled'), true);
    assert.equal(Object.hasOwn(D.splitMarked('@@disabled@@\n@@end@@'), 'system'), false);
  });
});

test('malformed post-change list preserves applyVerified not-verified fallback', async t => {
  const { calls } = setup(t, [
    { match: 'pm list packages -d', stdout: list(), once: true },
    { match: 'pm list packages -d', stdout: '@@all@@\npackage:com.example.app\n' },
    { match: 'pm disable-user', stdout: 'disabled\n' },
  ]);
  const r = JSON.parse((await P.adbApp({ action: 'disable', serial: SERIAL, packages: [PKG], dry_run: false, canary: false }))[0].text);
  assert.equal(r.applied.length, 1); assert.match(r.applied[0].warning, /not verified/);
  assert.ok(calls().some(c => /pm disable-user/.test(c)));
});

test('snapshot I/O failure names applied packages and manual undo, stops before the next batch', async t => {
  for (const kind of ['mkdirSync', 'writeFileSync', 'renameSync']) for (const mode of ['disable', 'uninstall']) {
    await t.test(`${mode}: ${kind}`, async t => {
      const { dir, calls } = setup(t, [
        { match: 'pm list packages -d', stdout: list(ALL, [], [PKG, NEXT]), once: true },
        { match: 'pm list packages -d', stdout: mode === 'disable' ? list(ALL, [PKG], [PKG, NEXT]) : list(ALL.filter(p => p !== PKG), [], [NEXT]) },
        { match: 'pm disable-user|pm uninstall', stdout: 'Success\n' },
      ]);
      const original = fs[kind];
      fs[kind] = function (p, ...args) {
        if (String(p).startsWith(dir) && calls().some(c => /pm disable-user|pm uninstall/.test(c))) {
          const e = new Error('injected disk failure'); e.code = 'EIO'; throw e;
        }
        return original.call(this, p, ...args);
      };
      try {
        await assert.rejects(P.adbApp({ action: mode, serial: SERIAL, packages: [PKG, NEXT], dry_run: false,
          batch_size: 1, backup: false, force: true, canary: false }), e => {
          assert.match(e.message, /already changed/i); assert.match(e.message, /com\.example\.app/);
          assert.match(e.message, mode === 'disable' ? /pm enable/ : /cmd package install-existing/);
          assert.ok(e.message.includes(SERIAL));
          if (kind === 'renameSync') assert.match(e.message, /\.tmp-.*rename it to state\.json/s);
          return true;
        });
      } finally { fs[kind] = original; }
      assert.equal(calls().filter(c => /pm disable-user|pm uninstall/.test(c)).length, 1);
      assert.ok(!calls().some(c => /(?:pm enable|install-existing)/.test(c)));
    });
  }
});

test('snapshot failure in a later batch reports earlier changes too, with user APK recovery limits', async t => {
  const { dir, calls } = setup(t, [
    { match: 'pm list packages -d', stdout: list(), once: true },
    { match: 'pm list packages -d', stdout: list(ALL.filter(p => p !== PKG)), once: true },
    { match: 'pm list packages -d', stdout: list([HOME, LAST, 'android']) },
    { match: 'pm uninstall', stdout: 'Success\n' },
  ]);
  const original = fs.writeFileSync; let writes = 0;
  fs.writeFileSync = function (p, ...args) {
    if (String(p).startsWith(dir) && String(p).includes('state.json.tmp') && ++writes === 2) throw new Error('disk full');
    return original.call(this, p, ...args);
  };
  try {
    await assert.rejects(P.adbApp({ action: 'uninstall', serial: SERIAL, packages: [PKG, NEXT, LAST],
      dry_run: false, backup: false, force: true, canary: false, batch_size: 1 }), e => {
      assert.match(e.message, /com\.example\.app/); assert.match(e.message, /com\.example\.next/);
      assert.match(e.message, /no APK backup/i); assert.match(e.message, /install/i); return true;
    });
  } finally { fs.writeFileSync = original; }
  assert.equal(calls().filter(c => /pm uninstall/.test(c)).length, 2);
});

test('snapshot failure after user removal names the saved APKs for manual installation', async t => {
  const { dir } = setup(t, [
    { match: 'pm list packages -d', stdout: list(), once: true },
    { match: 'pm list packages -d', stdout: list(ALL.filter(p => p !== PKG)) },
    { match: 'pm uninstall', stdout: 'Success\n' },
  ]);
  const backup = path.join(dir, 'apk', PKG, '0'); fs.mkdirSync(backup, { recursive: true });
  const apk = path.join(backup, 'base.apk'); fs.writeFileSync(apk, 'APK');
  const original = fs.writeFileSync;
  fs.writeFileSync = function (p, ...args) {
    if (String(p).includes('state.json.tmp')) throw new Error('disk full');
    return original.call(this, p, ...args);
  };
  try {
    await assert.rejects(P.adbApp({ action: 'uninstall', serial: SERIAL, packages: [PKG], dry_run: false, canary: false }), e => {
      assert.match(e.message, /already changed/i); assert.match(e.message, /install -r/);
      assert.ok(e.message.includes(apk)); return true;
    });
  } finally { fs.writeFileSync = original; }
});

test('manual recovery commands follow the optional serial for shell and APK undo', async t => {
  for (const serial of [undefined, SERIAL]) for (const kind of ['disable', 'uninstall-system', 'uninstall-user']) {
    await t.test(`${kind}: ${serial || 'omitted'}`, async t => {
      const mode = kind === 'disable' ? 'disable' : 'uninstall';
      const system = kind === 'uninstall-system' ? [PKG] : [];
      const { dir, calls } = setup(t, [
        { match: '^get-serialno$', stdout: SERIAL + '\n' },
        { match: 'pm list packages -d', stdout: list(ALL, [], system), once: true },
        { match: 'pm list packages -d', stdout: mode === 'disable' ? list(ALL, [PKG]) : list(ALL.filter(p => p !== PKG)) },
        { match: 'pm disable-user|pm uninstall', stdout: 'Success\n' },
      ]);
      if (kind === 'uninstall-user') {
        const backup = path.join(dir, 'apk', PKG, '0'); fs.mkdirSync(backup, { recursive: true });
        fs.writeFileSync(path.join(backup, 'base.apk'), 'APK');
      }
      const original = fs.writeFileSync;
      fs.writeFileSync = function (p, ...args) {
        if (String(p).includes('state.json.tmp')) throw new Error('injected disk failure');
        return original.call(this, p, ...args);
      };
      try {
        await assert.rejects(P.adbApp({ action: mode, ...(serial === undefined ? {} : { serial }), packages: [PKG],
          dry_run: false, backup: kind === 'uninstall-user', force: true, canary: false }), e => {
          const prefix = serial === undefined ? 'adb' : `adb -s '${SERIAL}'`;
          const undo = kind === 'disable' ? 'shell pm enable' : kind === 'uninstall-system' ? 'shell cmd package install-existing' : 'install -r';
          assert.ok(e.message.includes(`manual undo: ${prefix} ${undo}`), e.message);
          assert.doesNotMatch(e.message, /undefined/);
          if (serial === undefined) assert.doesNotMatch(e.message, /adb -s /);
          return true;
        });
      } finally { fs.writeFileSync = original; }
      assert.equal(calls().filter(c => /pm disable-user|pm uninstall/.test(c)).length, 1);
    });
  }
});

test('canary explicitly reports account check skipped when baseline or post-batch count is unavailable', async t => {
  for (const unavailable of ['before', 'after', 'both']) await t.test(unavailable, async t => {
    const rules = [{ match: 'pm list packages -d', stdout: list(), once: true },
      { match: 'pm list packages -d', stdout: list(ALL, [PKG]) }];
    if (unavailable !== 'after') rules.push({ match: 'dumpsys account.*sed', code: 1, once: unavailable === 'before' });
    if (unavailable === 'after') rules.push({ match: 'dumpsys account.*sed', stdout: 'com.example.account\n', once: true },
      { match: 'dumpsys account.*sed', code: 1 });
    const { calls } = setup(t, rules);
    const r = JSON.parse((await P.adbApp({ action: 'disable', serial: SERIAL, packages: [PKG], dry_run: false }))[0].text);
    assert.equal(r.canary[0].ok, true); assert.equal(r.canary[0].accounts_checked, false);
    assert.match(r.canary[0].notes.join(' '), /account check did not run/i);
    assert.ok(calls().some(c => /category\.HOME.*tail/.test(c)));
    assert.ok(!calls().some(c => /pm enable/.test(c)));
  });
});
