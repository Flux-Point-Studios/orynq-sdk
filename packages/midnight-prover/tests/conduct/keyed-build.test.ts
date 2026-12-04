import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as L9 from "@midnightntwrk/ledger-v9";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkKeyedBuild, genesisCheckpoint, keyedBuild, loadKeyedReplay, replayCall, replayDeploy, replayDeployState, replayLedger, stepOpeningOf,
  type KeyedReplay, type ReplayCheckpoint, type StepOpening,
} from "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay";
import { runCase, STEP_FIXTURE, worldOf } from "./steps.js";

const pkg = resolve(import.meta.dirname, "../..");
const pinnedBuild = join(pkg, "conduct-managed/replay");
const GENERATED_FILES = ["compiler/contract-info.json", "contract/index.js"];
// The replay with its constructor edited to leave the start cursor's spend at zero: its circuits, and so its ZKIR, are the pinned ones.
const constructorMutant = join(pkg, "conduct-managed/mutants/replay_start_spend_dropped");
const CIRCUITS = Object.keys(JSON.parse(readFileSync(join(pkg, "circuits/conduct/pins.json"), "utf8")).units.replay.circuits as object).sort();
const scratch = mkdtempSync(join(tmpdir(), "conduct-keyed-test-"));
// The generated contract imports compact-runtime, which a copy outside the package resolves through this link.
symlinkSync(join(pkg, "node_modules"), join(scratch, "node_modules"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const proverKey = (name: string) => new Uint8Array(Buffer.from(`prover key of ${name}`));
// A ledger 9 deploy parses each verifier key, so the stand-ins are the on-chain proof contract's committed keys.
const committedKey = (name: string) => new Uint8Array(readFileSync(join(pkg, "onchain/managed/keys", `${name}.verifier`)));
const VERIFIER_KEYS: Readonly<Record<string, Uint8Array>> = {
  st_ea: committedKey("proveRolling1"), st_pa: committedKey("proveCapability"), st_pd4: committedKey("proveRolling1"),
};

/** The pinned build's contract and IR with stand-in keys: a keyed build as compactc lays one out. */
function keyedCopy(): string {
  const dir = mkdtempSync(join(scratch, "keyed-"));
  for (const part of ["compiler", "contract", "zkir"]) cpSync(join(pinnedBuild, part), join(dir, part), { recursive: true });
  mkdirSync(join(dir, "keys"));
  for (const name of CIRCUITS) {
    writeFileSync(join(dir, `keys/${name}.prover`), proverKey(name));
    writeFileSync(join(dir, `keys/${name}.verifier`), VERIFIER_KEYS[name]!);
  }
  return dir;
}

const refusal = (run: Promise<unknown>) => run.then(() => "accepted", (error: Error) => error.message);

describe("checkKeyedBuild", () => {
  it("pins three replay circuits", () => {
    expect(CIRCUITS).toEqual(["st_ea", "st_pa", "st_pd4"]);
  });

  it("accepts the pinned build's ZKIR under any keys", async () => {
    const dir = keyedCopy();
    expect(await refusal(checkKeyedBuild(dir))).toBe("accepted");
    for (const name of CIRCUITS) writeFileSync(join(dir, `keys/${name}.verifier`), Uint8Array.of(1, 2, 3));
    expect(await refusal(checkKeyedBuild(dir))).toBe("accepted");
  });

  it("refuses each circuit whose ZKIR differs from its pin, with its keys untouched", async () => {
    for (const name of CIRCUITS) {
      const dir = keyedCopy();
      appendFileSync(join(dir, `zkir/${name}.zkir`), " ");
      expect(await refusal(checkKeyedBuild(dir)), name).toBe(`${name}: ZKIR differs from its pin`);
    }
  });

  it("refuses each circuit whose ZKIR is another circuit's", async () => {
    for (const [at, name] of CIRCUITS.entries()) {
      const dir = keyedCopy();
      copyFileSync(join(pinnedBuild, `zkir/${CIRCUITS[(at + 1) % CIRCUITS.length]}.zkir`), join(dir, `zkir/${name}.zkir`));
      expect(await refusal(checkKeyedBuild(dir)), name).toBe(`${name}: ZKIR differs from its pin`);
    }
  });

  it("refuses a build without a pinned circuit's ZKIR, or with a circuit the pins do not hold", async () => {
    for (const name of CIRCUITS) {
      const dir = keyedCopy();
      unlinkSync(join(dir, `zkir/${name}.zkir`));
      expect(await refusal(checkKeyedBuild(dir)), name).toBe(`${name}: the keyed build holds no ZKIR`);
    }
    const dir = keyedCopy();
    copyFileSync(join(dir, "zkir/st_pa.zkir"), join(dir, "zkir/st_pa_extra.zkir"));
    expect(await refusal(checkKeyedBuild(dir))).toBe("the keyed build holds circuits the pins do not: st_pa_extra");
  });
});

describe("the keyed build's generated contract code", () => {
  it("is the mutant's own, with ZKIR identical to the pinned build's", () => {
    for (const name of CIRCUITS) expect(readFileSync(join(constructorMutant, `zkir/${name}.zkir`)).equals(readFileSync(join(pinnedBuild, `zkir/${name}.zkir`))), name).toBe(true);
    expect(readFileSync(join(constructorMutant, "contract/index.js")).equals(readFileSync(join(pinnedBuild, "contract/index.js")))).toBe(false);
  });

  it("must match its pins: a build whose contract is the constructor mutant's is refused, though its ZKIR matches", async () => {
    const dir = keyedCopy();
    cpSync(join(constructorMutant, "contract"), join(dir, "contract"), { recursive: true });
    expect(await refusal(checkKeyedBuild(dir))).toBe("contract/index.js differs from its pin");
    expect(await refusal(loadKeyedReplay(dir))).toBe("contract/index.js differs from its pin");
  });

  it("refuses each generated file changed by one byte, or missing", async () => {
    for (const file of GENERATED_FILES) {
      const changed = keyedCopy();
      appendFileSync(join(changed, file), " ");
      expect(await refusal(checkKeyedBuild(changed)), file).toBe(`${file} differs from its pin`);
      expect(await refusal(loadKeyedReplay(changed)), file).toBe(`${file} differs from its pin`);
      const missing = keyedCopy();
      unlinkSync(join(missing, file));
      expect(await refusal(checkKeyedBuild(missing)), file).toBe(`the keyed build holds no ${file}`);
    }
  });
});

describe("loadKeyedReplay", () => {
  it("returns each pinned circuit's keys and binary IR, and keyedBuild deploys its verifier keys", async () => {
    const dir = keyedCopy();
    const replay = await loadKeyedReplay(dir);
    expect([...replay.keys.keys()].sort()).toEqual(CIRCUITS);
    for (const [name, key] of replay.keys) {
      expect(new Uint8Array(key.proverKey), name).toEqual(proverKey(name));
      expect(new Uint8Array(key.verifierKey), name).toEqual(VERIFIER_KEYS[name]);
      expect(new Uint8Array(key.ir), name).toEqual(new Uint8Array(readFileSync(join(pinnedBuild, `zkir/${name}.bzkir`))));
    }
    expect(Object.fromEntries(Object.entries(keyedBuild(replay).verifierKeys).map(([name, key]) => [name, new Uint8Array(key)]))).toEqual(VERIFIER_KEYS);
  });

  it("refuses a build checkKeyedBuild refuses, or whose binary IR differs from its pin", async () => {
    const tampered = keyedCopy();
    appendFileSync(join(tampered, "zkir/st_pd4.zkir"), " ");
    expect(await refusal(loadKeyedReplay(tampered))).toBe("st_pd4: ZKIR differs from its pin");
    for (const name of CIRCUITS) {
      const dir = keyedCopy();
      appendFileSync(join(dir, `zkir/${name}.bzkir`), Uint8Array.of(0));
      expect(await refusal(checkKeyedBuild(dir)), name).toBe(`${name}: binary IR differs from its pin`);
      expect(await refusal(loadKeyedReplay(dir)), name).toBe(`${name}: binary IR differs from its pin`);
    }
    const extra = keyedCopy();
    copyFileSync(join(extra, "zkir/st_pa.zkir"), join(extra, "zkir/st_pa_extra.zkir"));
    expect(await refusal(loadKeyedReplay(extra))).toBe("the keyed build holds circuits the pins do not: st_pa_extra");
  });
});

describe("replayDeploy and replayCall", () => {
  const cumulative = STEP_FIXTURE.cases.find(c => c.name === "cumulative")!;
  const ttl = new Date(Date.now() + 600_000);
  let openings: StepOpening[];
  let checkpoint: ReplayCheckpoint;
  let replay: KeyedReplay;
  beforeAll(async () => {
    openings = (await runCase(cumulative, 0)).map(step => stepOpeningOf(step, worldOf(cumulative)));
    checkpoint = genesisCheckpoint(openings[0]!.statement.atoms as Uint8Array, openings.map(o => o.statement.rollAfter as Uint8Array));
    replay = await loadKeyedReplay(keyedCopy());
  });

  it("deploys exactly the state given, and calls a step against it", () => {
    const state = replayDeployState(9, keyedBuild(replay), checkpoint);
    const { tx, deploy } = replayDeploy("undeployed", state, ttl);
    expect(Buffer.from(deploy.initialState.serialize()).equals(Buffer.from(state.serialize()))).toBe(true);
    const actions = [...tx.intents!.values()].flatMap(intent => intent.actions);
    expect(actions).toHaveLength(1);
    expect(String((actions[0] as L9.ContractDeploy).address)).toBe(String(deploy.address));
    expect(replayLedger(replay, state)).toMatchObject({ nextSequence: 0n, complete: false });

    const address = String(deploy.address);
    const { tx: call, after } = replayCall(replay, "undeployed", address, state, openings[0]!, L9.LedgerParameters.initialParameters(), ttl);
    const calls = [...call.intents!.values()].flatMap(intent => intent.actions) as L9.ContractCall[];
    expect(calls.map(c => [String(c.address), c.entryPoint])).toEqual([[address, openings[0]!.circuit]]);
    expect(after).toMatchObject({ nextSequence: 1n, latestRoot: openings[0]!.statement.rollAfter, spent: 4n, complete: false });
  });

  it("refuses a circuit the replay or the keyed build does not hold", () => {
    const state = replayDeployState(9, keyedBuild(replay), checkpoint);
    const address = String(replayDeploy("undeployed", state, ttl).deploy.address);
    const parameters = L9.LedgerParameters.initialParameters();
    expect(() => replayCall(replay, "undeployed", address, state, { ...openings[0]!, circuit: "st_xx" }, parameters, ttl))
      .toThrow(`the replay at ${address} has no operation st_xx`);
    const extra = replayDeployState(9, { ...keyedBuild(replay), verifierKeys: { ...keyedBuild(replay).verifierKeys, st_xx: VERIFIER_KEYS.st_pa! } }, checkpoint);
    expect(() => replayCall(replay, "undeployed", address, extra, { ...openings[0]!, circuit: "st_xx" }, parameters, ttl))
      .toThrow("the keyed build has no circuit st_xx");
  });
});
