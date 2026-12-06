// The PoAC rehearsal's approval and exclusion: the approved intent it reads and the identity it records that intent
// under, the one-run lock of its state directory, and the record that binds one approved intent to one mandate.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readPrivateFile, writePrivateFile } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { readJsonFile } from "../src/json-file.js";
import { formatDust, parseDust } from "../src/preflight.js";

export const PREPROD_GENESIS = "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b";

/** The transactions an approved intent may name, by the replay height the run reaches. */
export const REHEARSAL_PLANS = [
  ["conduct-replay-v1 deploy", "conduct-replay-v1 st_pa"],
  ["conduct-replay-v1 deploy", "conduct-replay-v1 st_pa", "conduct-replay-v1 h1 deploy", "conduct-replay-v1 h1 st_pa", "conduct-replay-v1 h1 st_pd4"],
] as const;

export interface RehearsalIntent {
  readonly expiresAt: string;
  readonly genesis: string;
  readonly maxFeeDustPerTransaction: string;
  readonly network: "preprod";
  readonly payer: string;
  readonly transactions: readonly string[];
  /** The sha256 of each replay circuit's verifier key the deploys write on chain. */
  readonly verifierKeys: Readonly<Record<string, string>>;
}

/** An approved intent with every value in one spelling, its identity (the sha256 of that form), its cap in SPECK and its expiry. */
export interface ApprovedIntent {
  readonly intent: RehearsalIntent;
  readonly identity: string;
  readonly cap: bigint;
  readonly expiresAt: number;
  /** The replay height its transactions take the run to. */
  readonly height: number;
}

const FIELDS = ["expiresAt", "genesis", "maxFeeDustPerTransaction", "network", "payer", "transactions", "verifierKeys"];
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`${name} is not a string`);
  return value;
}

// The instant an ISO 8601 time with a timezone names; a time with none, or on no calendar day, is refused.
function instant(value: string, name: string): number {
  const zone = ISO_8601.exec(value);
  const at = Date.parse(value);
  const offset = zone?.[1] === undefined ? 0 : (zone[1] === "-" ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3])) * 60_000;
  if (!zone || !Number.isFinite(at) || new Date(at + offset).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new Error(`${name} is not an ISO 8601 time with a timezone`);
  }
  return at;
}

/**
 * Reads an approved intent, refusing one that names other fields, another network or genesis, other transactions than
 * one of `REHEARSAL_PLANS`, any scalar that is not a string, or an expiry that has passed or names no timezone. Its
 * identity covers its values, not their spelling: the cap as DUST, the expiry as an instant, hex in lower case.
 */
export function readIntent(file: string, now = Date.now()): ApprovedIntent {
  const read = readJsonFile(file);
  if (typeof read !== "object" || read === null || Array.isArray(read)) throw new Error("the intent is not a JSON object");
  const fields = read as Record<string, unknown>;
  if (Object.keys(fields).sort().join() !== FIELDS.join()) throw new Error("the intent names other fields than the approved ones");
  const genesis = text(fields.genesis, "genesis").toLowerCase();
  if (text(fields.network, "network") !== "preprod" || genesis !== PREPROD_GENESIS) throw new Error("the intent does not target Midnight preprod");
  const payer = text(fields.payer, "payer").toLowerCase();
  const cap = parseDust(text(fields.maxFeeDustPerTransaction, "maxFeeDustPerTransaction"));
  if (cap === null || cap <= 0n) throw new Error("maxFeeDustPerTransaction is not a positive DUST amount");
  const height = REHEARSAL_PLANS.findIndex(plan => JSON.stringify(plan) === JSON.stringify(fields.transactions));
  if (height < 0) throw new Error("the intent names other transactions");
  const keys = fields.verifierKeys;
  if (typeof keys !== "object" || keys === null || Array.isArray(keys)) throw new Error("verifierKeys is not an object");
  const verifierKeys = Object.fromEntries(Object.entries(keys).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, digest]) => {
    if (typeof digest !== "string" || !SHA256.test(digest)) throw new Error(`verifierKeys.${name} is not a sha256`);
    return [name, digest.toLowerCase()];
  }));
  const expiresAt = instant(text(fields.expiresAt, "expiresAt"), "expiresAt");
  if (!(expiresAt > now)) throw new Error("the intent has expired");
  const intent: RehearsalIntent = {
    expiresAt: new Date(expiresAt).toISOString(), genesis, maxFeeDustPerTransaction: formatDust(cap), network: "preprod", payer,
    transactions: REHEARSAL_PLANS[height]!, verifierKeys,
  };
  return { intent, identity: sha256(JSON.stringify(intent)), cap, expiresAt, height };
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Writes `text` to a new private file under a random name in `dir` and links it to `name`; false if `name` exists. The
// random name is removed and the directory synced whatever happens, so only a killed process leaves a file behind,
// and no later process can meet it under its own name.
function linkNew(dir: string, name: string, text: string): boolean {
  const temp = join(dir, `.${name}.${randomBytes(8).toString("hex")}`);
  writePrivateFile(temp, text);
  try {
    linkSync(temp, join(dir, name));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
    syncDirectory(dir);
  }
}

const LOCK = "run.lock";
const PID_LINE = /^([1-9]\d{0,9})\n$/;
const SIGNALS = ["SIGINT", "SIGTERM"] as const;

interface Holder { readonly pid: number; readonly text: string; readonly dev: number; readonly ino: number }

// The lock file's holder, or undefined when there is no lock file; a file that names no pid is refused.
function holderOf(file: string): Holder | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const { dev, ino } = fstatSync(fd);
    const text = readFileSync(fd, "utf8");
    const pid = Number(PID_LINE.exec(text)?.[1]);
    if (!(pid <= 0x7fffffff)) throw new Error(`${file} names no process; remove it once no rehearsal runs`);
    return { pid, text, dev, ino };
  } finally {
    closeSync(fd);
  }
}

// Only ESRCH says the holder is gone; any other probe failure (EPERM for another user's process) refuses.
function alive(pid: number, file: string): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    throw new Error(`cannot tell whether pid ${pid}, which holds ${file}, is alive (${code ?? message})`);
  }
}

// Moves the stale lock aside under a name of its own, then checks that what it moved is still that lock. Another run
// that took the lock over in between gets its lock back, and this run stops.
function reap(dir: string, file: string, stale: Holder): void {
  const aside = join(dir, `.${LOCK}.stale.${randomBytes(8).toString("hex")}`);
  try {
    renameSync(file, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const moved = statSync(aside);
  if (moved.dev === stale.dev && moved.ino === stale.ino && readFileSync(aside, "utf8") === stale.text) {
    rmSync(aside);
    syncDirectory(dir);
    return;
  }
  try {
    linkSync(aside, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`two other rehearsal runs took ${file} at the same time; stop every run (one lock is at ${aside})`);
  }
  rmSync(aside);
  syncDirectory(dir);
  throw new Error(`another rehearsal run took over the stale lock ${file} at the same time`);
}

// The release of the lock this process linked at `file`: it removes the lock only while the lock is still that file
// naming this process, and it runs on SIGINT and SIGTERM before the signal stops the process.
function holding(file: string): () => void {
  const { dev, ino } = statSync(file);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const signal of SIGNALS) process.off(signal, stop);
    const held = statSync(file, { throwIfNoEntry: false });
    if (held?.dev === dev && held.ino === ino && readFileSync(file, "utf8") === `${process.pid}\n`) {
      unlinkSync(file);
      syncDirectory(dirname(file));
    }
  };
  const stop = (signal: NodeJS.Signals) => {
    release();
    process.kill(process.pid, signal);
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  return release;
}

/**
 * Takes the one-run lock of `dir`: a file naming this process, linked into place whole. A lock whose holder is gone
 * (ESRCH) is taken over; one whose holder lives, cannot be probed, or that names no process is refused. Returns the
 * release, which also runs on SIGINT and SIGTERM.
 */
export function runLock(dir: string): () => void {
  const file = join(dir, LOCK);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (linkNew(dir, LOCK, String(process.pid))) return holding(file);
    const holder = holderOf(file);
    if (holder === undefined) continue;
    if (alive(holder.pid, file)) throw new Error(`another rehearsal run (pid ${holder.pid}) holds ${file}`);
    reap(dir, file, holder);
  }
  throw new Error(`${file} could not be taken`);
}

/**
 * Records `text` at `file` once: written whole under a random name, linked into place and the directory synced, so a
 * crash never leaves a partial record. Returns whether `file` holds `text`; false when it already held other text.
 */
export function recordOnce(file: string, text: string): boolean {
  linkNew(dirname(file), basename(file), text);
  return readPrivateFile(file) === text;
}

/** Records, once, that the approved intent whose binding file is `file` covers `binding`; another binding is refused. */
export function bindIntent(file: string, binding: string): void {
  if (!recordOnce(file, binding)) throw new Error(`the approved intent already covers another mandate (${file}); a new rehearsal needs a new approved intent`);
}
