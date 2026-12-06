// The rehearsal lock's scenarios, each run against a given build of rehearsal/lock.ts: lock.test.ts runs them on the
// source and lock-mutants.test.ts on one-edit mutants of it.
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { vi } from "vitest";
import type * as Lock from "../lock.js";

export type LockModule = typeof Lock;

// Every directory a test makes lives under the rehearsal's own .tmp and is removed after its file.
const made: string[] = [];
export function scratch(prefix: string): string {
  const parent = new URL("../.tmp/", import.meta.url).pathname;
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(`${parent}${prefix}-`);
  made.push(dir);
  return dir;
}
export const removeScratch = () => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
};

/** A pid no process holds: a child's, once it has exited. */
export const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid!;

export const PAYER = "mn_addr_preprod18hnkqxax2qyjrkm8ats9dkmr9vlwh0v6mvtfhtt4t5tvzq5t4l7sc2xpu6";
export const INTENT = {
  network: "preprod",
  genesis: "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b",
  payer: PAYER,
  maxFeeDustPerTransaction: "1",
  transactions: ["conduct-replay-v1 deploy", "conduct-replay-v1 st_pa"],
  verifierKeys: { st_ea: "aa".repeat(32), st_pa: "bb".repeat(32), st_pd4: "cc".repeat(32) },
  expiresAt: "2099-01-01T00:00:00Z",
};

/** Writes an intent file of `text`, or of the fixture intent with `changes`, and returns its path. */
export function intentFile(dir: string, changes: Record<string, unknown> | string = {}): string {
  const file = join(dir, `intent-${made.length}-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, typeof changes === "string" ? changes : JSON.stringify({ ...INTENT, ...changes }), { mode: 0o600 });
  return file;
}

/** Whether "1" and "1.0" DUST, with the expiry written with Z and with .000Z, give one intent identity. */
export function spellingsAgree(lock: LockModule): boolean {
  const dir = scratch("spellings");
  const short = lock.readIntent(intentFile(dir, { maxFeeDustPerTransaction: "1", expiresAt: "2099-01-01T00:00:00Z" })).identity;
  const long = lock.readIntent(intentFile(dir, { maxFeeDustPerTransaction: "1.0", expiresAt: "2099-01-01T00:00:00.000Z" })).identity;
  return short === long;
}

/**
 * Two takers find the same stale lock: the second one runs while the first probes the dead holder, so both read the
 * stale lock before either replaces it. Returns how many hold the lock, the refusals, what their releases threw and
 * whether a lock is left after them.
 */
export function racedTakeover(lock: LockModule): { holders: number; refusals: string[]; releaseErrors: string[]; left: boolean } {
  const dir = scratch("race");
  writeFileSync(join(dir, "run.lock"), `${deadPid()}\n`, { mode: 0o600 });
  const releases: (() => void)[] = [];
  const refusals: string[] = [];
  const take = () => {
    try {
      releases.push(lock.runLock(dir));
    } catch (error) {
      refusals.push((error as Error).message);
    }
  };
  const real = process.kill.bind(process);
  let interleaved = false;
  const probe = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (!interleaved) {
      interleaved = true;
      take();
    }
    return real(pid, signal);
  });
  try { take(); } finally { probe.mockRestore(); }
  const releaseErrors: string[] = [];
  for (const release of releases) {
    try {
      release();
    } catch (error) {
      releaseErrors.push((error as Error).message);
    }
  }
  return { holders: releases.length, refusals, releaseErrors, left: existsSync(join(dir, "run.lock")) };
}

/** Whether a run's release leaves the lock another run (the parent process) now holds in its place. */
export function releaseSparesOthers(lock: LockModule): boolean {
  const dir = scratch("release");
  const file = join(dir, "run.lock");
  const release = lock.runLock(dir);
  renameSync(file, join(dir, "moved-aside"));
  writeFileSync(join(dir, "other"), `${process.ppid}\n`, { mode: 0o600 });
  linkSync(join(dir, "other"), file);
  release();
  return existsSync(file) && readFileSync(file, "utf8") === `${process.ppid}\n`;
}

type FsName = "linkSync" | "openSync" | "fsyncSync";
/** Replaces node:fs functions, for this process's ESM importers too, until the returned restore is called. */
export function patchFs(patches: { [K in FsName]?: (real: (typeof import("node:fs"))[K]) => (typeof import("node:fs"))[K] }): () => void {
  const fs = createRequire(import.meta.url)("node:fs") as Record<FsName, unknown>;
  const saved = Object.fromEntries(Object.keys(patches).map(name => [name, fs[name as FsName]]));
  for (const [name, patch] of Object.entries(patches)) fs[name as FsName] = (patch as (real: unknown) => unknown)(saved[name]);
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, saved);
    syncBuiltinESMExports();
  };
}
