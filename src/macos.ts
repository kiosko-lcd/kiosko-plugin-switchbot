/**
 * The macOS reader, through CoreBluetooth, with no native addon: a small
 * Swift program (macos/switchbot-listen.swift, shipped as source) built on
 * first use with Apple's Command Line Tools (`swiftc`) into the plugin's data
 * folder, then run for each scan window. It scans with duplicates allowed
 * and writes one JSON line per SwitchBot advertisement:
 *
 *   {"state":"poweredOn","auth":"allowedAlways"}               the adapter, when it changes
 *   {"id":"<uuid>","rssi":-71,"md":{"0969":"…"},"sd":{"fd3d":"…"},"name":"…"}
 *
 * `md` is the manufacturer data without its company id, `sd` the service
 * data, both in hex: the same bytes BlueZ gives, so the decoder is the same.
 *
 * Addresses: CoreBluetooth hides them and gives each device a UUID of its own
 * on each Mac. SwitchBot puts the device's address in the first six bytes of
 * its 0x0969 manufacturer data (decode.ts), so the reader keys each device by
 * that address, as on Linux: names, history and the remembered models carry
 * over between systems. A device heard without it (old firmware's 0x0059, or
 * a scan response alone) takes the address learnt for its UUID earlier, or
 * else the UUID itself.
 *
 * Bluetooth permission (TCC): macOS asks for it on behalf of the
 * "responsible" app, the one that started the process (Terminal, sshd,
 * Kiosko's node). The helper starts itself again as its own responsible
 * process (responsibility_spawnattrs_setdisclaim, as Chromium and LLDB do),
 * with an Info.plist in its binary (bundle id dev.kioskolcd.switchbot-listen,
 * "Kiosko SwitchBot", and the usage text), so that macOS asks for, and
 * remembers, this helper whoever started Kiosko. The grant is tied to the
 * binary: a helper built again from changed source is asked about again.
 *
 * Bluetooth audio: macOS's Bluetooth controller shares the radio between a
 * scan and audio itself, and CoreBluetooth says nothing about audio playing,
 * so `whileAudio` doesn't apply here: every window is a normal one.
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPANY_IDS, addressOfMd } from './decode.ts';
import type { Advert, ReaderStatus } from './types.ts';

/** The helper's name: also its code signature's identifier, so the same source builds the same binary. */
export const HELPER = 'switchbot-listen';

/** What the helper says about the adapter: CBManagerState and CBManager.authorization. */
export interface AdapterLine {
  state: string;
  auth?: string;
}

export interface HelperAdvert {
  id: string;
  rssi?: number;
  md?: Record<string, string>;
  sd?: Record<string, string>;
  name?: string;
}

export type HelperLine = { adapter: AdapterLine } | { advert: HelperAdvert } | null;

const HEX = /^(?:[0-9a-f]{2})*$/i;
const bytes = (h: unknown): number[] | undefined => (typeof h === 'string' && HEX.test(h) ? (h.match(/../g) ?? []).map((b) => parseInt(b, 16)) : undefined);

/** One line of the helper's output; null for anything else (a blank line, a warning). */
export function parseHelperLine(line: string): HelperLine {
  const s = line.trim();
  if (!s.startsWith('{')) return null;
  let o: unknown;
  try {
    o = JSON.parse(s);
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  const r = o as Record<string, unknown>;
  if (typeof r.state === 'string') return { adapter: typeof r.auth === 'string' ? { state: r.state, auth: r.auth } : { state: r.state } };
  if (typeof r.id !== 'string' || !r.id) return null;
  const a: HelperAdvert = { id: r.id };
  if (typeof r.rssi === 'number') a.rssi = r.rssi;
  if (r.md && typeof r.md === 'object') a.md = r.md as Record<string, string>;
  if (r.sd && typeof r.sd === 'object') a.sd = r.sd as Record<string, string>;
  if (typeof r.name === 'string') a.name = r.name;
  return { advert: a };
}

/**
 * An advertisement as the decoder takes it, keyed by the device's address:
 * from its 0x0969 manufacturer data, or learnt for its UUID before (`macOf`,
 * updated here), or else its UUID. Null when it has no SwitchBot data.
 */
export function advertOf(h: HelperAdvert, at: number, macOf: Map<string, string>): Advert | null {
  let md: number[] | undefined;
  let company: number | undefined;
  for (const id of COMPANY_IDS) {
    const key = Object.keys(h.md ?? {}).find((k) => parseInt(k, 16) === id);
    const b = key ? bytes(h.md![key]) : undefined;
    if (b?.length) {
      md = b;
      company = id;
      break;
    }
  }
  let sd: number[] | undefined;
  for (const uuid of ['fd3d', '0d00']) {
    const key = Object.keys(h.sd ?? {}).find((k) => k.toLowerCase() === uuid || k.toLowerCase() === `0000${uuid}-0000-1000-8000-00805f9b34fb`);
    const b = key ? bytes(h.sd![key]) : undefined;
    if (b?.length) {
      sd = b;
      break;
    }
  }
  if (!md && !sd) return null;
  const id = h.id.toUpperCase();
  const fromMd = company === 0x0969 && md ? addressOfMd(md) : undefined;
  if (fromMd) macOf.set(id, fromMd);
  const a: Advert = { address: fromMd ?? macOf.get(id) ?? id, at };
  if (md) a.md = md;
  if (sd) a.sd = sd;
  if (h.rssi !== undefined) a.rssi = h.rssi;
  return a;
}

/** Where to allow the helper, as System Settings names it. */
export const WHERE = 'System Settings → Privacy & Security → Bluetooth';

/** What a status says for the adapter's last state; undefined: on, scanning. */
export function adapterStatus(a: AdapterLine | undefined): Pick<ReaderStatus, 'state' | 'message'> | undefined {
  if (!a)
    return { state: 'off', message: `waiting for Bluetooth permission: answer "Kiosko SwitchBot would like to use Bluetooth" on the Mac's screen, or allow it in ${WHERE}` };
  switch (a.state) {
    case 'poweredOn':
      return undefined;
    case 'poweredOff':
      return { state: 'off', message: 'Bluetooth is off' };
    case 'unsupported':
      return { state: 'off', message: 'no Bluetooth Low Energy adapter' };
    case 'unauthorized':
      if (a.auth === 'restricted') return { state: 'off', message: 'Bluetooth is restricted on this Mac (a configuration profile or Screen Time)' };
      if (a.auth === 'notDetermined')
        return { state: 'off', message: `macOS could not ask for Bluetooth permission (Kiosko started over ssh?): allow "Kiosko SwitchBot" (switchbot-listen) in ${WHERE}, or start Kiosko once from the Mac itself to answer the prompt` };
      return { state: 'off', message: `Bluetooth permission denied: turn on "Kiosko SwitchBot" (switchbot-listen) in ${WHERE}` };
    default:
      // resetting, unknown: it comes on in a moment.
      return { state: 'off', message: `Bluetooth is not ready (${a.state})` };
  }
}

/* Building the helper --------------------------------------------------------------------- */

/** The helper's sources: macos/ next to src/ or dist/. */
export const HELPER_SOURCES = fileURLToPath(new URL('../macos/', import.meta.url));

export class NoCompiler extends Error {
  constructor() {
    super("the macOS reader builds a small Bluetooth helper with Apple's Command Line Tools, which aren't installed: run xcode-select --install");
  }
}

export interface BuildEnv {
  run: (cmd: string, args: string[], o: { signal: AbortSignal; timeoutMs: number; cwd?: string }) => Promise<string>;
  signal: AbortSignal;
  /** The plugin's data folder: the helper is built there. */
  dataDir: string;
  /** Where macos/ is (tests). */
  sources?: string;
}

const building = new Map<string, Promise<string>>();

/**
 * The helper's path, built if it isn't yet: `<dataDir>/macos-helper/<hash of
 * its sources>/switchbot-listen`. The same sources keep the same binary (and
 * the Bluetooth permission given to it); new ones build a new one.
 */
export async function ensureHelper(env: BuildEnv): Promise<string> {
  const src = env.sources ?? HELPER_SOURCES;
  const [swift, plist] = await Promise.all([readFile(join(src, `${HELPER}.swift`)), readFile(join(src, 'Info.plist'))]);
  const hash = createHash('sha256').update(swift).update('\0').update(plist).digest('hex').slice(0, 16);
  const dir = join(env.dataDir, 'macos-helper', hash);
  const out = join(dir, HELPER);
  if (await exists(out)) return out;
  let p = building.get(out);
  if (!p) {
    p = build(env, src, dir).finally(() => building.delete(out));
    building.set(out, p);
  }
  return p;
}

const exists = (p: string) =>
  stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

async function build(env: BuildEnv, src: string, dir: string): Promise<string> {
  // xcode-select -p only says where the tools are; swiftc without them would open Apple's install dialog.
  try {
    await env.run('xcode-select', ['-p'], { signal: env.signal, timeoutMs: 10_000 });
  } catch {
    throw new NoCompiler();
  }
  // Built in a folder of its own, from copies of the sources next to it, with relative paths, and
  // renamed into place: the same sources give the same binary wherever the plugin and its data
  // are (paths end up in it), with its own name (its signature's identifier), so the Bluetooth
  // permission given to one build holds for the next.
  const tmp = `${dir}.building-${process.pid}`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  try {
    await Promise.all([`${HELPER}.swift`, 'Info.plist'].map((f) => copyFile(join(src, f), join(tmp, f))));
    await env.run('swiftc', ['-O', '-o', HELPER, `${HELPER}.swift`, '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', 'Info.plist'], {
      signal: env.signal,
      timeoutMs: 80_000,
      cwd: tmp,
    });
    await Promise.all([`${HELPER}.swift`, 'Info.plist'].map((f) => rm(join(tmp, f), { force: true })));
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return join(dir, HELPER);
}
