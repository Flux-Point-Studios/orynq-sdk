import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as lock from "../lock.js";
import { bindIntent, readIntent, runLock } from "../lock.js";
import { deadPid, INTENT, intentFile, patchFs, racedTakeover, releaseSparesOthers, removeScratch, scratch, spellingsAgree } from "./lock-scenarios.js";

afterAll(removeScratch);
afterEach(() => vi.restoreAllMocks());

const LOCK_MODULE = new URL("../lock.ts", import.meta.url).href;

// Runs `body` (an ESM script that sees LOCK, the lock module's URL, and ARG) in a child Node process.
function child(body: string, arg: string) {
  const script = `const LOCK = process.argv[1]; const ARG = process.argv[2];\n${body}`;
  return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, LOCK_MODULE, arg], { stdio: ["ignore", "pipe", "pipe"] });
}

describe("the rehearsal's run lock", () => {
  it("refuses a second taker while its holder lives, and is free again once released", () => {
    const dir = scratch("live");
    const release = runLock(dir);
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe(`${process.pid}\n`);
    expect(() => runLock(dir)).toThrow(`another rehearsal run (pid ${process.pid}) holds ${join(dir, "run.lock")}`);
    release();
    release();
    expect(existsSync(join(dir, "run.lock"))).toBe(false);
    runLock(dir)();
  });

  it("takes over a lock whose holder is gone", () => {
    const dir = scratch("stale");
    writeFileSync(join(dir, "run.lock"), `${deadPid()}\n`, { mode: 0o600 });
    const release = runLock(dir);
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe(`${process.pid}\n`);
    release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("leaves exactly one holder when two takers find the same stale lock", () => {
    const { holders, refusals, releaseErrors, left } = racedTakeover(lock);
    expect(holders).toBe(1);
    expect(releaseErrors).toEqual([]);
    expect(refusals).toEqual([expect.stringContaining("took over the stale lock")]);
    expect(left).toBe(false);
  });

  it.each(["EPERM", "EINVAL", "ENOSYS"])("counts only ESRCH as a dead holder: a probe failing with %s refuses", code => {
    const dir = scratch("probe");
    const holder = deadPid();
    writeFileSync(join(dir, "run.lock"), `${holder}\n`, { mode: 0o600 });
    vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    expect(() => runLock(dir)).toThrow(`cannot tell whether pid ${holder}, which holds ${join(dir, "run.lock")}, is alive (${code})`);
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe(`${holder}\n`);
  });

  it("refuses a lock held by a process it may not signal", () => {
    expect(process.getuid?.()).not.toBe(0);
    const dir = scratch("init");
    writeFileSync(join(dir, "run.lock"), "1\n", { mode: 0o600 });
    expect(() => runLock(dir)).toThrow("(EPERM)");
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe("1\n");
  });

  it.each(["", "\n", "garbage\n", "0\n", "-1\n", "12abc\n", "1.5\n", " 42\n", "042\n", "99999999999999999999\n"])("refuses a lock file holding %j, which names no process", text => {
    const dir = scratch("garbage");
    writeFileSync(join(dir, "run.lock"), text, { mode: 0o600 });
    expect(() => runLock(dir)).toThrow(`${join(dir, "run.lock")} names no process`);
    expect(readFileSync(join(dir, "run.lock"), "utf8")).toBe(text);
  });

  it("releases only its own lock", () => {
    expect(releaseSparesOthers(lock)).toBe(true);
  });

  it.each(["SIGINT", "SIGTERM"] as const)("releases its lock when the run is stopped with %s, and then stops", async signal => {
    const dir = scratch("signal");
    const holder = child(`const { runLock } = await import(LOCK); runLock(ARG); process.stdout.write("held\\n"); setInterval(() => {}, 1000);`, dir);
    await once(holder.stdout, "data");
    expect(readFileSync(join(dir, "run.lock"), "utf8").trim()).toBe(String(holder.pid));
    holder.kill(signal);
    const [code, stopped] = await once(holder, "close");
    expect({ code, stopped }).toEqual({ code: null, stopped: signal });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("the approved intent's identity", () => {
  it("is the same for \"1\" and \"1.0\" DUST, and for an expiry written with Z and with .000Z", () => {
    expect(spellingsAgree(lock)).toBe(true);
    const dir = scratch("identity");
    const identity = (changes: Record<string, unknown>) => readIntent(intentFile(dir, changes)).identity;
    expect(identity({ maxFeeDustPerTransaction: "1.0" })).toBe(identity({ maxFeeDustPerTransaction: "1" }));
    expect(identity({ maxFeeDustPerTransaction: "01.000000000000000" })).toBe(identity({ maxFeeDustPerTransaction: "1" }));
    expect(identity({ expiresAt: "2099-01-01T00:00:00.000Z" })).toBe(identity({}));
    expect(identity({ expiresAt: "2099-01-01T01:00:00+01:00" })).toBe(identity({}));
    expect(identity({ verifierKeys: { st_pd4: "CC".repeat(32), st_pa: "bb".repeat(32), st_ea: "aa".repeat(32) } })).toBe(identity({}));
  });

  it("is the same whatever the file's key order and whitespace", () => {
    const dir = scratch("layout");
    const reordered = Object.fromEntries(Object.entries(INTENT).reverse());
    expect(readIntent(intentFile(dir, JSON.stringify(reordered, null, 2))).identity).toBe(readIntent(intentFile(dir)).identity);
  });

  it("differs when any value differs", () => {
    const dir = scratch("values");
    const identities = [
      {}, { maxFeeDustPerTransaction: "1.000000000000001" }, { expiresAt: "2099-01-01T00:00:00.001Z" }, { payer: `${INTENT.payer.slice(0, -1)}7` },
      { verifierKeys: { ...INTENT.verifierKeys, st_pa: "dd".repeat(32) } },
    ].map(changes => readIntent(intentFile(dir, changes)).identity);
    expect(new Set(identities).size).toBe(identities.length);
  });

  it("returns the normalised intent, its cap in SPECK and its expiry", () => {
    const { intent, cap, expiresAt, height } = readIntent(intentFile(scratch("normalised"), { maxFeeDustPerTransaction: "10.50", expiresAt: "2099-01-01T01:00:00+01:00" }));
    expect(intent).toEqual({ ...INTENT, maxFeeDustPerTransaction: "10.5", expiresAt: "2099-01-01T00:00:00.000Z" });
    expect(cap).toBe(10_500_000_000_000_000n);
    expect(expiresAt).toBe(Date.parse("2099-01-01T00:00:00Z"));
    expect(height).toBe(0);
  });

  it("takes an intent naming two deploys and three steps to height 1, under an identity of its own", () => {
    const dir = scratch("height");
    const transactions = [
      "conduct-replay-v1 deploy", "conduct-replay-v1 st_pa", "conduct-replay-v1 h1 deploy", "conduct-replay-v1 h1 st_pa", "conduct-replay-v1 h1 st_pd4",
    ];
    const one = readIntent(intentFile(dir, { transactions }));
    expect(one.height).toBe(1);
    expect(one.intent.transactions).toEqual(transactions);
    expect(one.identity).not.toBe(readIntent(intentFile(dir)).identity);
    expect(() => readIntent(intentFile(dir, { transactions: transactions.slice(0, 4) }))).toThrow("the intent names other transactions");
  });

  it.each([
    ["a fee cap written as a number", { maxFeeDustPerTransaction: 1 }, "maxFeeDustPerTransaction is not a string"],
    ["an expiry written as a number", { expiresAt: 4070908800000 }, "expiresAt is not a string"],
    ["a payer written as a number", { payer: 1 }, "payer is not a string"],
    ["a verifier key written as a number", { verifierKeys: { ...INTENT.verifierKeys, st_pa: 1 } }, "verifierKeys.st_pa is not a sha256"],
    ["a transaction written as a number", { transactions: ["conduct-replay-v1 deploy", 1] }, "the intent names other transactions"],
    ["an expiry that names no timezone", { expiresAt: "2099-01-01T00:00:00" }, "expiresAt is not an ISO 8601 time with a timezone"],
    ["an expiry on no calendar day", { expiresAt: "2099-02-30T00:00:00Z" }, "expiresAt is not an ISO 8601 time with a timezone"],
    ["a fee cap of no DUST", { maxFeeDustPerTransaction: "0.0" }, "maxFeeDustPerTransaction is not a positive DUST amount"],
    ["a fee cap past 15 places", { maxFeeDustPerTransaction: "1.0000000000000001" }, "maxFeeDustPerTransaction is not a positive DUST amount"],
    ["an expired intent", { expiresAt: "2001-01-01T00:00:00Z" }, "the intent has expired"],
    ["another network", { network: "mainnet" }, "the intent does not target Midnight preprod"],
    ["another genesis", { genesis: "00".repeat(32) }, "the intent does not target Midnight preprod"],
    ["another field", { note: "x" }, "the intent names other fields than the approved ones"],
  ])("refuses %s", (_name, changes, refusal) => {
    expect(() => readIntent(intentFile(scratch("refused"), changes))).toThrow(refusal);
  });
});

describe("the binding of an approved intent to one mandate", () => {
  it("binds once, accepts the same binding again and refuses another", () => {
    const file = join(scratch("bind"), "intent-x.json");
    bindIntent(file, "one");
    bindIntent(file, "one");
    expect(() => bindIntent(file, "two")).toThrow("the approved intent already covers another mandate");
    expect(readdirSync(dirname(file))).toEqual(["intent-x.json"]);
  });

  it("is not blocked by a file a crashed run of the same pid left", () => {
    const file = join(scratch("reused-pid"), "intent-x.json");
    writeFileSync(`${file}.${process.pid}.next`, "left\n", { mode: 0o600 });
    bindIntent(file, "one");
    expect(readFileSync(file, "utf8")).toBe("one\n");
  });

  it("leaves no file named for its pid when killed inside, and a rerun binds", async () => {
    const dir = scratch("killed");
    const file = join(dir, "intent-x.json");
    const killed = child(`const fs = process.getBuiltinModule("node:fs"); fs.linkSync = () => process.kill(process.pid, "SIGKILL");
      process.getBuiltinModule("node:module").syncBuiltinESMExports(); const { bindIntent } = await import(LOCK); bindIntent(ARG, "one");`, file);
    const [, stopped] = await once(killed, "close");
    expect(stopped).toBe("SIGKILL");
    expect(readdirSync(dir).filter(name => name.includes(String(killed.pid)))).toEqual([]);
    expect(existsSync(file)).toBe(false);
    bindIntent(file, "one");
    expect(readFileSync(file, "utf8")).toBe("one\n");
  });

  it("leaves no file of its own when its link fails", () => {
    const dir = scratch("link-fails");
    const restore = patchFs({ linkSync: () => () => { throw Object.assign(new Error("EIO: i/o error, link"), { code: "EIO" }); } });
    try {
      expect(() => bindIntent(join(dir, "intent-x.json"), "one")).toThrow("EIO");
    } finally { restore(); }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("fsyncs the state directory after linking the binding into place", () => {
    const dir = scratch("fsync");
    const file = join(dir, "intent-x.json");
    const events: string[] = [];
    const opened = new Map<number, string>();
    const restore = patchFs({
      openSync: real => ((path: string, ...rest: never[]) => {
        const fd = (real as (...args: unknown[]) => number)(path, ...rest);
        opened.set(fd, String(path));
        return fd;
      }) as never,
      fsyncSync: real => (fd => {
        events.push(`fsync ${opened.get(fd as number)}`);
        real(fd);
      }),
      linkSync: real => ((from, to) => {
        real(from, to);
        events.push(`link ${String(to)}`);
      }),
    });
    try { bindIntent(file, "one"); } finally { restore(); }
    const linked = events.indexOf(`link ${file}`);
    expect(linked).toBeGreaterThanOrEqual(0);
    expect(events.slice(linked + 1)).toContain(`fsync ${dir}`);
  });
});
