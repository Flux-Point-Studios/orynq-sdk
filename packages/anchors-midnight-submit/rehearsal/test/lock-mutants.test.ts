import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import * as source from "../lock.js";
import { racedTakeover, releaseSparesOthers, removeScratch, scratch, spellingsAgree, type LockModule } from "./lock-scenarios.js";

afterAll(removeScratch);

// One-edit mutants of rehearsal/lock.ts, each written beside a copy of the source with its relative imports made
// absolute, and killed by a scenario the source passes.
const SOURCE = resolve(import.meta.dirname, "../lock.ts");
const MUTANTS: Readonly<Record<string, readonly [string, string]>> = {
  // A stale lock taken over without checking that what was moved aside is still that lock.
  takeover_without_recheck: ["if (moved.dev === stale.dev && moved.ino === stale.ino && readFileSync(aside, \"utf8\") === stale.text) {", "if (moved) {"],
  // A release that removes whatever lock is there.
  release_any_pid: ["if (held?.dev === dev && held.ino === ino && readFileSync(file, \"utf8\") === `${process.pid}\\n`) {", "if (held) {"],
  // The intent identified by its file's text, not its values.
  identity_raw_text: ["identity: sha256(JSON.stringify(intent))", "identity: sha256(readFileSync(file, \"utf8\"))"],
};

const absolute = (text: string) => text.replace(/from "(\.\.\/[^"]+)"/g, (_match, path: string) =>
  `from ${JSON.stringify(resolve(import.meta.dirname, "..", path).replace(/\.js$/, ".ts"))}`);

async function mutant(id: string): Promise<LockModule> {
  const [find, replace] = MUTANTS[id]!;
  const text = readFileSync(SOURCE, "utf8");
  expect(text.split(find).length, `${id} applies once`).toBe(2);
  const dir = join(scratch("lock-mutant"), id);
  mkdirSync(dir);
  writeFileSync(join(dir, "lock.ts"), absolute(text.replace(find, () => replace)));
  return import(pathToFileURL(join(dir, "lock.ts")).href);
}

describe("the rehearsal lock's mutants are killed, with the source as the control", () => {
  it("control: the source leaves one holder of a raced stale lock, releases only its own lock, and identifies an intent by its values", () => {
    expect(racedTakeover(source).holders).toBe(1);
    expect(releaseSparesOthers(source)).toBe(true);
    expect(spellingsAgree(source)).toBe(true);
  });

  it("takeover_without_recheck: two takers of the same stale lock both hold it", async () => {
    expect(racedTakeover(await mutant("takeover_without_recheck")).holders).toBe(2);
  });

  it("release_any_pid: a run's release removes the lock another run holds", async () => {
    expect(releaseSparesOthers(await mutant("release_any_pid"))).toBe(false);
  });

  it("identity_raw_text: \"1\" and \"1.0\" DUST, or Z and .000Z, give two identities", async () => {
    expect(spellingsAgree(await mutant("identity_raw_text"))).toBe(false);
  });
});
