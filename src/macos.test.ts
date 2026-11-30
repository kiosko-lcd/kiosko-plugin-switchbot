import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { decode } from './decode.ts';
import { HELPER, HELPER_SOURCES, adapterStatus, advertOf, ensureHelper, parseHelperLine, type HelperAdvert } from './macos.ts';
import { scan, type Env, type Stream } from './readers.ts';
import { readSwitchBot, type Options, type StateFile } from './source.ts';
import { emptyStore, type Store } from './state.ts';

const SCAN = readFileSync(new URL('./fixtures/corebluetooth-scan.jsonl', import.meta.url), 'utf8');
const DENIED_SSH = readFileSync(new URL('./fixtures/corebluetooth-denied-ssh.jsonl', import.meta.url), 'utf8');
const T0 = Date.parse('2026-11-30T16:00:00Z');
const PLAN = { listenMs: 10_000, pollMs: 10_000, whileAudio: 'short' as const, shortMs: 3000 };

const adverts = (text: string) =>
  text
    .split('\n')
    .map(parseHelperLine)
    .filter((l): l is { advert: HelperAdvert } => !!l && 'advert' in l)
    .map((l) => l.advert);

/** A fake Mac: the helper's lines come from `lines`, and what was run is recorded. */
function macEnv(lines: string, o: { code?: number | null; stderr?: string; missing?: boolean; run?: Env['run'] } = {}) {
  const calls: string[][] = [];
  let stopped = false;
  const stream: Stream = async (cmd, args, { onLine }) => {
    calls.push([cmd, ...args]);
    if (o.missing) throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
    for (const l of lines.split('\n')) {
      if (onLine(l) === 'stop') {
        stopped = true;
        break;
      }
    }
    return { code: o.code === undefined ? 0 : o.code, stderr: o.stderr ?? '' };
  };
  const env: Env = {
    platform: 'darwin',
    signal: new AbortController().signal,
    now: () => T0,
    sleep: async () => {},
    run: o.run ?? (async (cmd, args) => (calls.push([cmd, ...args]), '')),
    hold: () => {
      throw new Error('no bluetoothctl on a Mac');
    },
    stream,
    helper: '/fake/switchbot-listen',
  };
  return { env, calls, stopped: () => stopped };
}

test('the helper\'s lines: the adapter, the advertisements, anything else skipped', () => {
  const lines = SCAN.split('\n').map(parseHelperLine);
  assert.deepEqual(lines[0], { adapter: { state: 'poweredOn', auth: 'allowedAlways' } });
  assert.equal(adverts(SCAN).length, 7);
  assert.equal(parseHelperLine('not JSON: a warning'), null);
  assert.equal(parseHelperLine('{"rssi":-50}'), null);
  assert.equal(parseHelperLine('{broken'), null);
  assert.deepEqual(parseHelperLine(DENIED_SSH), { adapter: { state: 'unauthorized', auth: 'notDetermined' } });
});

test('the address comes back from the 0x0969 manufacturer data: keys, names and history as on Linux', () => {
  const macOf = new Map<string, string>();
  const [outdoor] = adverts(SCAN);
  const a = advertOf(outdoor!, T0, macOf);
  assert.equal(a?.address, 'C7:6B:06:06:05:55');
  assert.equal(a?.rssi, -71);
  assert.deepEqual(a?.md, [0xc7, 0x6b, 6, 6, 5, 0x55, 0x5d, 2, 0, 0x95, 0x3a, 0]);
  assert.deepEqual(a?.sd, [0x77, 0x00, 0x41]);
  // The same bytes BlueZ gave for this thermometer, so the same reading (decode.test.ts).
  const d = decode(a!.sd, a!.md);
  assert.deepEqual([d?.model, d?.temperature, d?.humidity, d?.battery], ['outdoor-meter', 21, 58, 65]);
  assert.equal(macOf.get('00000000-0000-4000-8000-000000000001'), 'C7:6B:06:06:05:55');
});

test('a scan response heard alone takes the address learnt for its UUID; without one, the UUID', () => {
  const macOf = new Map<string, string>();
  const all = adverts(SCAN).map((h) => advertOf(h, T0, macOf));
  // Line 7: 0x…002's scan response, no manufacturer data, after its advertisement.
  assert.equal(all[5]?.address, 'C8:6B:82:06:69:6B');
  assert.equal(all[5]?.md, undefined);
  // Old firmware's 0x0059 isn't known to start with the address: keyed by the UUID.
  assert.equal(all[6]?.address, '00000000-0000-4000-8000-000000000005');
  // Heard alone, before anything else from it: the UUID, until its advertisement comes.
  assert.equal(advertOf({ id: 'abcdef00-0000-4000-8000-000000000009', sd: { fd3d: '770041' } }, T0, new Map())?.address, 'ABCDEF00-0000-4000-8000-000000000009');
  // Neither SwitchBot manufacturer data nor service data: not one of them.
  assert.equal(advertOf({ id: 'x', md: { '004c': '0215' } }, T0, macOf), null);
  assert.equal(advertOf({ id: 'x', md: { '0969': 'zz' } }, T0, macOf), null);
});

test('macOS window: every SwitchBot heard once, keyed by address, with what the decoder needs', async () => {
  const { env, calls } = macEnv(SCAN);
  const res = await scan(env, PLAN);
  assert.deepEqual(calls, [['/fake/switchbot-listen', '10']]);
  assert.deepEqual(res.status, { reader: 'macos', state: 'ok', scan: 'normal', heard: 5 });
  assert.deepEqual(res.adverts.map((a) => a.address).sort(), ['00000000-0000-4000-8000-000000000005', 'B0:E9:FE:A9:EA:B1', 'C7:6B:06:06:05:55', 'C8:6B:82:06:69:6B', 'CB:39:CD:C4:3D:46']);
  const door = res.adverts.find((a) => a.address === 'CB:39:CD:C4:3D:46')!;
  assert.deepEqual([decode(door.sd, door.md)?.model, decode(door.sd, door.md)?.open], ['contact', true]);
  const presence = res.adverts.find((a) => a.address === 'B0:E9:FE:A9:EA:B1')!;
  assert.deepEqual([decode(presence.sd, presence.md)?.model, decode(presence.sd, presence.md)?.battery], ['presence', 100]);
  // The same thermometer heard twice with the same bytes: one, with its latest RSSI.
  assert.equal(res.adverts.find((a) => a.address === 'C7:6B:06:06:05:55')?.rssi, -69);
});

test('macOS over ssh (captured): no permission and no prompt, said with what to allow and where', async () => {
  const { env, stopped } = macEnv(`${DENIED_SSH}${SCAN}`);
  const res = await scan(env, PLAN);
  assert.equal(stopped(), true, 'the window ends at once');
  assert.deepEqual(res.adverts, []);
  assert.equal(res.status.state, 'off');
  assert.equal(res.status.scan, 'none');
  assert.match(res.status.message!, /could not ask for Bluetooth permission/);
  assert.match(res.status.message!, /"Kiosko SwitchBot"/);
  assert.match(res.status.message!, /System Settings → Privacy & Security → Bluetooth/);
});

test('macOS: denied, restricted, Bluetooth off, no adapter, a prompt not answered yet', async () => {
  const msg = async (line: string) => (await scan(macEnv(line).env, PLAN)).status;
  assert.match((await msg('{"state":"unauthorized","auth":"denied"}')).message!, /^Bluetooth permission denied: turn on "Kiosko SwitchBot" \(switchbot-listen\) in System Settings → Privacy & Security → Bluetooth$/);
  assert.match((await msg('{"state":"unauthorized","auth":"restricted"}')).message!, /restricted/);
  assert.deepEqual(await msg('{"state":"poweredOff","auth":"allowedAlways"}'), { reader: 'macos', state: 'off', message: 'Bluetooth is off', scan: 'none' });
  assert.equal((await msg('{"state":"unsupported","auth":"allowedAlways"}')).message, 'no Bluetooth Low Energy adapter');
  // While macOS shows its prompt the helper hears nothing and says nothing.
  const waiting = await msg('');
  assert.equal(waiting.state, 'off');
  assert.match(waiting.message!, /^waiting for Bluetooth permission: answer .* on the Mac's screen, or allow it in System Settings → Privacy & Security → Bluetooth$/);
  assert.deepEqual(adapterStatus({ state: 'poweredOn', auth: 'allowedAlways' }), undefined);
});

test('macOS: a helper that fails or is missing is an error, not a permission to wait for', async () => {
  const crashed = await scan(macEnv('', { code: 134, stderr: 'dyld: something\nmore' }).env, PLAN);
  assert.deepEqual(crashed.status, { reader: 'macos', state: 'error', message: 'switchbot-listen exited with 134: dyld: something', scan: 'none' });
  const missing = await scan(macEnv('', { missing: true }).env, PLAN);
  assert.equal(missing.status.state, 'error');
  assert.match(missing.status.message!, /ENOENT/);
});

test('each system its reader: BlueZ on Linux, the helper on macOS, not yet on Windows', async () => {
  const mac = macEnv(SCAN);
  assert.equal((await scan(mac.env, PLAN)).status.reader, 'macos');
  const linuxCalls: string[] = [];
  const linux = await scan({ ...mac.env, platform: 'linux', run: async (cmd) => (linuxCalls.push(cmd), '{"type":"a{oa{sa{sv}}}","data":[{}]}') }, PLAN);
  assert.deepEqual([linux.status.reader, linux.status.message, linuxCalls], ['bluez', 'no Bluetooth adapter', ['busctl']]);
  const win = await scan({ ...mac.env, platform: 'win32' }, PLAN);
  assert.deepEqual([win.status.reader, win.status.state], ['windows', 'off']);
});

/* Building the helper ------------------------------------------------------------------- */

test('the helper\'s sources ship with the plugin', () => {
  assert.ok(existsSync(join(HELPER_SOURCES, `${HELPER}.swift`)));
  assert.match(readFileSync(join(HELPER_SOURCES, 'Info.plist'), 'utf8'), /NSBluetoothAlwaysUsageDescription/);
  // package.json ships the folder.
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files: string[] };
  assert.ok(pkg.files.includes('macos'));
});

test('the helper is built once, with the Info.plist in its binary, under a folder named by its sources', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'switchbot-mac-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const calls: string[][] = [];
  let cwd: string | undefined;
  const run: Env['run'] = async (cmd, args, o) => {
    calls.push([cmd, ...args]);
    if (cmd === 'swiftc') {
      cwd = o.cwd;
      // Its sources copied next to it, named relatively: the same binary wherever it is built.
      assert.ok(existsSync(join(o.cwd!, `${HELPER}.swift`)) && existsSync(join(o.cwd!, 'Info.plist')));
      writeFileSync(join(o.cwd!, args[args.indexOf('-o') + 1]!), 'binary');
    }
    return cmd === 'xcode-select' ? '/Library/Developer/CommandLineTools\n' : '';
  };
  const signal = new AbortController().signal;
  const [a, b] = await Promise.all([ensureHelper({ run, signal, dataDir }), ensureHelper({ run, signal, dataDir })]);
  assert.equal(a, b);
  assert.match(a, /macos-helper[/\\][0-9a-f]{16}[/\\]switchbot-listen$/);
  assert.ok(existsSync(a));
  assert.deepEqual(calls.map((c) => c[0]), ['xcode-select', 'swiftc'], 'built once, for both');
  const swiftc = calls[1]!;
  assert.deepEqual(swiftc.slice(1, 5), ['-O', '-o', HELPER, `${HELPER}.swift`]);
  assert.ok(swiftc.includes('__info_plist') && swiftc.at(-1) === 'Info.plist');
  assert.match(cwd!, /\.building-\d+$/);
  // Only the binary is left.
  assert.deepEqual(readdirSync(dirname(a)), [HELPER]);
  await ensureHelper({ run, signal, dataDir });
  assert.equal(calls.length, 2, 'already there: not built again');
});

test('no Command Line Tools: said, with how to install them, and swiftc never run (it would open Apple\'s dialog)', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'switchbot-mac-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const calls: string[] = [];
  const run: Env['run'] = async (cmd) => {
    calls.push(cmd);
    throw Object.assign(new Error('xcode-select: error: unable to get active developer directory'), { code: 2 });
  };
  const { env } = macEnv(SCAN, { run });
  delete env.helper;
  env.dataDir = dataDir;
  const res = await scan(env, PLAN);
  assert.deepEqual(calls, ['xcode-select']);
  assert.equal(res.status.state, 'off');
  assert.match(res.status.message!, /Command Line Tools.*xcode-select --install/);
});

test('a failed build says why', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'switchbot-mac-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const run: Env['run'] = async (cmd) => {
    if (cmd === 'swiftc') throw Object.assign(new Error('Command failed'), { stderr: 'error: no such module CoreBluetooth\n' });
    return '';
  };
  const { env } = macEnv(SCAN, { run });
  delete env.helper;
  env.dataDir = dataDir;
  const res = await scan(env, PLAN);
  assert.deepEqual(res.status, { reader: 'macos', state: 'error', message: 'could not build the Bluetooth helper: error: no such module CoreBluetooth', scan: 'none' });
});

/* End to end ------------------------------------------------------------------------------ */

const OPTIONS: Options = {
  devices: [],
  names: { 'c7:6b:06:06:05:55': 'Terrace', 'B0:E9:FE:A9:EA:B1': 'Hall' },
  openWarnMs: 0,
  openAlertMs: 10 * 60_000,
  showAlerts: true,
  alertDoors: [],
  batteryWarn: 20,
  batteryAlert: 10,
  units: 'auto',
  staleMs: 15 * 60_000,
  listenMs: 10_000,
  whileAudio: 'short',
};

test('on a Mac, the names given by address on Linux still name the devices', async () => {
  let s: Store = emptyStore();
  const state: StateFile = { load: async () => s, save: async (n) => void (s = n) };
  const { env } = macEnv(SCAN);
  const data = await readSwitchBot(OPTIONS, { now: T0, signal: env.signal }, { env, state });
  assert.equal(data.status.reader, 'macos');
  const terrace = data.devices.find((d) => d.key === 'C7:6B:06:06:05:55');
  assert.deepEqual([terrace?.name, terrace?.temperature, terrace?.humidity], ['Terrace', 21, 58]);
  assert.equal(data.devices.find((d) => d.key === 'B0:E9:FE:A9:EA:B1')?.name, 'Hall');
  assert.equal(data.devices.find((d) => d.key === 'CB:39:CD:C4:3D:46')?.open, true);
});
