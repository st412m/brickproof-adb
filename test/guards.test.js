'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const P = require('../src/apps.js');
const F = require('../src/files.js');
const A = require('../src/adb.js');
const { repeatable } = require('../src/registry.js');
const { tmpDir, writeJson, useFakeAdb } = require('./helpers.js');

const SERIAL = '192.0.2.50:5555';
const PKG = 'com.example.app', NEXT = 'com.example.next', LAST = 'com.example.last';
const HOME = 'com.example.home';
const CORE = ['android', 'com.android.systemui', 'com.android.providers.contacts'];
const PROPS = '@@sdk@@\n28\n@@model@@\nBox\n@@abilist@@\narm64-v8a\n@@locale_persist@@\nen-US\n@@density_physical@@\n320\n@@end@@\n';
const ID = '@@model@@\nBox\n@@serialno@@\nFAKE-GUARDS\n@@end@@\n';
const packageList = (all, system = CORE) => '@@all@@\n' + all.map(p => `package:${p}`).join('\n') +
  '\n@@system@@\n' + system.map(p => `package:${p}`).join('\n') + '\n@@disabled@@\n@@end@@\n';
const network = pkg => '@@uidmap@@\n' + (pkg ? `package:${pkg} uid:10001\n` : '') + '@@tcp@@\n' +
  'sl local_address rem_address st tx_queue rx_queue tr uid\n' + (pkg ?
    '0: 00000000:1942 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10001 0 0\n' +
    '1: 00000000:1942 340200C0:AAAA 01 00000000:00000000 00:00000000 00000000 10001 0 0\n' : '') + '@@end@@\n';

function setup({ all = [PKG, NEXT, LAST, HOME, ...CORE], serving = null, blind = false, rules = [] } = {}) {
  const root = tmpDir();
  P.configure({ store: root, allowUninstall: true, fileRoots: [root] });
  P._identityCache.clear();
  F.configure({ fileRoots: [root] });
  const fake = useFakeAdb([
    ...rules,
    { match: 'getprop ro\\.build\\.version\\.sdk', stdout: PROPS },
    { match: 'getprop ro\\.serialno', stdout: ID },
    { match: 'pm list packages -d', stdout: packageList(all) },
    { match: '/proc/net/tcp', stdout: blind ? '' : network(serving) },
    { match: 'cmd package resolve-activity.*category\\.HOME', stdout: `${HOME}/.Home\n` },
    { match: 'dumpsys account', stdout: 'Accounts:\n' },
    { match: 'pm clear', stdout: 'Success\n' },
    { match: 'pm enable', stdout: 'enabled\n' },
    { match: 'pm uninstall', stdout: 'Success\n' },
    { match: '^install ', stdout: 'Success\n' },
    { match: '.', stdout: '' },
  ]);
  const state = path.join(root, 'Box_FAKE-GUARDS', 'state.json');
  writeJson(state, { entries: [{ package: PKG, mode: 'disable', system: true, backup: null }] });
  const apk = path.join(root, 'demo.apk'); fs.writeFileSync(apk, 'FAKE');
  return { root, fake, state, apk, calls: () => fake.log().map(a => a.join(' ')) };
}

const values = [undefined, null, '', true, 'true', ' TRUE ', false, 'false', ' FALSE ', 'yes', '1', 1, 0, 'nope', [], {}, '0', 'no'];
const isFalse = v => v === false || (typeof v === 'string' && v.trim().toLowerCase() === 'false');
const label = v => v === undefined ? 'omitted' : JSON.stringify(v);
const mutation = /pm (?:clear|disable-user|uninstall|enable)|install-existing|\binstall(?:-multiple)? -r/;

test('dry_run table: package actions and adb_install mutate only on explicit false', async t => {
  for (const action of ['disable', 'uninstall', 'enable', 'restore', 'clear', 'install']) {
    for (const value of values) await t.test(`${action}: ${label(value)}`, async () => {
      const { calls, apk } = setup();
      if (action !== 'install') {
        assert.equal(P.dryRunOf(action, { dry_run: value }), !isFalse(value));
        assert.equal(repeatable('adb_app', { action, dry_run: value }), !isFalse(value));
        await P.adbApp({ action, serial: SERIAL, packages: [PKG], dry_run: value, backup: false, force: true, canary: false });
      } else {
        assert.equal(F.installDryRun(value).dryRun, !isFalse(value));
        assert.equal(repeatable('adb_install', { apk_path: apk, dry_run: value }), !isFalse(value));
        await F.install({ apk_path: apk, serial: SERIAL, dry_run: value });
      }
      assert.equal(calls().some(c => mutation.test(c)), isFalse(value), calls().join('\n'));
    });
  }
});

test('stop and backup keep defaults but ambiguous dry_run values preview; coerceBool stays unchanged', () => {
  for (const action of ['stop', 'backup']) for (const value of values) {
    const expected = value === undefined || value === null || value === '' ? false :
      typeof value === 'boolean' ? value : String(value).toLowerCase() === 'true';
    const dryRun = value === undefined || value === null || value === '' ? false : !isFalse(value);
    assert.equal(P.dryRunOf(action, { dry_run: value }), dryRun);
    assert.equal(A.coerceBool(value, false), expected);
  }
});

test('clear refuses every protected overlap in dry run and apply, with no override', async t => {
  for (const pkg of [...CORE, HOME]) for (const dry_run of [true, false]) await t.test(`${pkg}: ${dry_run}`, async () => {
    const { calls } = setup();
    await assert.rejects(P.adbApp({ action: 'clear', serial: SERIAL, packages: [PKG, pkg], dry_run, force: true, force_network: true }),
      e => e.message.startsWith('REFUSED: the list contains protected packages - ' + pkg + '.') &&
        e.message.endsWith('Nothing was applied. Remove them from the list by hand; the tool has no override.'));
    assert.equal(calls().filter(c => c.includes('/proc/net/tcp')).length, 1);
    assert.ok(!calls().some(c => /pm clear/.test(c)));
  });
});

test('clear network refusal precedes protected refusal and reads one socket snapshot', async () => {
  const { calls } = setup({ serving: 'android' });
  await assert.rejects(P.adbApp({ action: 'clear', serial: SERIAL, packages: ['android'], dry_run: false, force: true }), /^Error: REFUSED \(clear\):/);
  assert.equal(calls().filter(c => c.includes('/proc/net/tcp')).length, 1);
  assert.ok(!calls().some(c => /pm clear/.test(c)));
});

test('clear and stop reject a missing package before mutating any package', async t => {
  for (const action of ['clear', 'stop']) for (const dry_run of [true, false]) await t.test(`${action}: ${dry_run}`, async () => {
    const { calls } = setup();
    await assert.rejects(P.adbApp({ action, serial: SERIAL, packages: [PKG, 'com.example.absent'], dry_run }), /Not installed.*com\.example\.absent/);
    assert.ok(!calls().some(c => /pm clear|am force-stop/.test(c)));
  });
});

test('clear dry run warns of permanent loss and cannot be restored; no mutation or snapshot change', async () => {
  const { calls, state } = setup(); const before = fs.readFileSync(state);
  const out = (await P.adbApp({ action: 'clear', serial: SERIAL, packages: [PKG] }))[0].text;
  assert.match(out, /permanent|lost for good/i);
  assert.match(out, /restore.*(?:cannot|does not)|(?:cannot|does not).*restore/i);
  assert.ok(!calls().some(c => /pm clear/.test(c)));
  assert.ok(fs.readFileSync(state).equals(before));
});

test('clear reports failed output per package and continues after it', async t => {
  for (const response of [{ stdout: 'Failed\n' }, { stdout: '' }, { stdout: 'Success but uncertain\n' },
    { code: 1, stderr: 'clear refused\n' }]) await t.test(JSON.stringify(response), async () => {
    const { calls, state } = setup({ rules: [{ match: `pm clear '${NEXT}'`, ...response }] });
    const before = fs.readFileSync(state);
    const out = (await P.adbApp({ action: 'clear', serial: SERIAL, packages: [PKG, NEXT, LAST], dry_run: false }))[0].text;
    assert.match(out, /com\.example\.app: Success/);
    assert.match(out, /com\.example\.next: (?:FAILED|Error|ERROR|failed)/);
    assert.match(out, /com\.example\.last: Success/);
    assert.equal(calls().filter(c => /pm clear/.test(c)).length, 3);
    assert.ok(fs.readFileSync(state).equals(before));
  });
});

test('stop may force-stop a protected package without collecting the protected set', async () => {
  const { calls } = setup();
  await P.adbApp({ action: 'stop', serial: SERIAL, packages: ['android'] });
  assert.ok(calls().some(c => /am force-stop 'android'/.test(c)));
  assert.equal(calls().filter(c => c.includes('/proc/net/tcp')).length, 1);
  assert.ok(!calls().some(c => /webviewupdate|default_input_method/.test(c)));
});

test('clear and stop blind-network notes contain one warning mark', async t => {
  for (const action of ['clear', 'stop']) for (const dry_run of [true, false]) await t.test(`${action}: ${dry_run}`, async () => {
    setup({ blind: true });
    const out = (await P.adbApp({ action, serial: SERIAL, packages: [PKG], dry_run }))[0].text;
    assert.match(out, /⚠ \/proc\/net/);
    assert.doesNotMatch(out, /⚠\s*⚠/);
  });
});

test('backup and canary stay enabled for ambiguous non-false values', async t => {
  for (const value of ['yes', '1', 1, 0, 'nope', [], {}, null, ' FALSE ', false]) await t.test(label(value), async () => {
    const { calls } = setup();
    const r = JSON.parse((await P.adbApp({ action: 'uninstall', serial: SERIAL, packages: [PKG], backup: value, canary: value }))[0].text);
    assert.equal(r.canary, !isFalse(value));
    assert.equal(r.plan[0].backup.startsWith('yes'), !isFalse(value));
    assert.ok(!calls().some(c => mutation.test(c)));
  });
});

test('ambiguous backup requests a backup for disable while the omitted default remains off', async () => {
  setup();
  const run = async extra => JSON.parse((await P.adbApp({ action: 'disable', serial: SERIAL, packages: [PKG], ...extra }))[0].text);
  assert.equal((await run({})).plan[0].backup, 'no');
  assert.match((await run({ backup: 'yes' })).plan[0].backup, /^yes/);
});

test('ambiguous backup and canary values still run both protections when applying uninstall', async () => {
  const { calls } = setup();
  const r = JSON.parse((await P.adbApp({ action: 'uninstall', serial: SERIAL, packages: [PKG],
    dry_run: false, backup: 'yes', canary: 'yes', force: true }))[0].text);
  assert.ok(calls().some(c => /pm path/.test(c)), 'backup was attempted');
  assert.ok(calls().some(c => /category\.HOME.*tail -n 1/.test(c)), 'post-batch launcher check ran');
  assert.equal(r.canary.length, 1);
});

test('ambiguous force and force_network values do not lift guards', async t => {
  for (const value of ['yes', '1', 1, 0, 'nope', [], {}]) await t.test(label(value), async () => {
    const { calls } = setup({ serving: PKG });
    await assert.rejects(P.adbApp({ action: 'clear', serial: SERIAL, packages: [PKG], dry_run: false, force: value, force_network: value }), /^Error: REFUSED \(clear\):/);
    assert.ok(!calls().some(c => /pm clear/.test(c)));
  });
});

test('ambiguous force does not continue after a failed APK backup', async () => {
  const { calls } = setup();
  const r = JSON.parse((await P.adbApp({ action: 'uninstall', serial: SERIAL, packages: [PKG], dry_run: false, force: 'yes', canary: false }))[0].text);
  assert.match(r.failed[0].error, /backup failed/);
  assert.ok(!calls().some(c => /pm uninstall/.test(c)));
});
