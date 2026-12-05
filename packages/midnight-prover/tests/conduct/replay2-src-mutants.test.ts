import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_REPLAY_V2, conductVerifierKeysDigest, mandateCommitment, type ConductCheckpointV2 } from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import * as endorserUnit from "../../src/conduct-replay.js";
import * as replayUnit from "../../src/conduct/replay-v2.js";
import { OPERATOR, operatorSignature, PINNED_KEYS, readOf, ROSTER, signerOf, TRUST } from "./endorsing.js";
import { deployState, REPLAY_FIXTURE_KEYS } from "./replay.js";
import { BOUND, C2, fixtureV2, mandateCall, NOW, REPLAY2_FIXTURE_KEYS, REPLAY2_UNIT, replay2Build, rollsOf, stepCalls } from "./replay2.js";
import { runCaseV2, SALT, v2World } from "./steps2.js";
import { STEP_FIXTURE, worldOf } from "./steps.js";

// One-edit mutants of the v2 replay's src, each written to conduct-managed/src-mutants/<id>/ with its relative imports made
// absolute, loaded beside the unit, and killed by a judgment the unit makes and the mutant does not.
const pkg = resolve(import.meta.dirname, "../..");
const REPLAY_SOURCE = "src/conduct/replay-v2.ts";
const ENDORSER_SOURCE = "src/conduct-replay.ts";
interface SrcMutant { readonly file: string; readonly edits: readonly (readonly [string, string])[] }
const SRC_MUTANTS: Readonly<Record<string, SrcMutant>> = {
  // A non-membership denial typed as a proved denial.
  outcome2_unprovable_as_deny: { file: REPLAY_SOURCE, edits: [['return { kind: "unprovable", reason: "non-membership", code: verdict };', 'return { kind: "deny", code: verdict as never, call: undefined as never, opening: undefined as never };']] },
  // A salt that is not drawn from the CSPRNG.
  salt2_fixed: { file: REPLAY_SOURCE, edits: [["new Uint8Array(randomBytes(32))", "new Uint8Array(32).fill(randomBytes(0).length)"]] },
  // A v2 checkpoint held to the endorser's v1 pin.
  dispatch2_v1_keys: { file: ENDORSER_SOURCE, edits: [["  pinned: pins => pins.verifierKeysDigestV2,", "  pinned: pins => pins.verifierKeysDigest,"]] },
  // A v2 mandate identified by C.
  endorse2_identity_c: { file: ENDORSER_SOURCE, edits: [["  identity: mandate => mandateCommitmentV2Hex(mandate as MandateV2),", "  identity: mandate => mandateCommitmentHex(mandate),"]] },
};

const absolute = (dir: string, text: string) => text.replace(/from "(\.{1,2}\/[^"]+)"/g, (_m, path: string) => {
  const target = resolve(pkg, dir, path);
  return `from ${JSON.stringify(target.endsWith(".js") ? target.replace(/\.js$/, ".ts") : target)}`;
});
async function loadMutant<T>(id: string): Promise<T> {
  const { file, edits } = SRC_MUTANTS[id]!;
  let text = readFileSync(join(pkg, file), "utf8");
  for (const [find, replace] of edits) {
    expect(text.split(find).length, `${id} applies once`).toBe(2);
    text = text.replace(find, () => replace);
  }
  const dir = join(pkg, "conduct-managed/src-mutants", id);
  mkdirSync(dir, { recursive: true });
  const name = file.split("/").at(-1)!;
  writeFileSync(join(dir, name), absolute(file.slice(0, file.lastIndexOf("/")), text));
  return import(pathToFileURL(join(dir, name)).href);
}

// The typed outcome of the first counterparty-miss step: unprovable, never a denial.
async function missOutcome(module: typeof replayUnit) {
  const c = STEP_FIXTURE.cases.find(entry => entry.name === "counterparty miss")!;
  const [step] = await runCaseV2(c);
  return module.stepOutcomeV2(step!, v2World(worldOf(c)), step!.state, { rest: new Uint8Array(32), clockBound: BOUND }).kind;
}
const saltsDiffer = (module: typeof replayUnit) => Buffer.from(module.newReplaySalt()).toString("hex") !== Buffer.from(module.newReplaySalt()).toString("hex");

// The honest cumulative chain deployed from `keys`; the endorser judges the checkpoint naming `identity` (its C2 unless named).
async function endorsement(module: typeof endorserUnit, keys: Readonly<Record<string, Uint8Array>>, identity?: (c2: string, c: string) => string): Promise<string> {
  const { world, openings } = await fixtureV2("cumulative");
  const build = await replay2Build(REPLAY2_UNIT, keys);
  const deployment = await deployState(endorserUnit.replayDeployStateV2(8, build, endorserUnit.genesisCheckpointV2(C2(world.mandate), SALT, rollsOf(openings))), REPLAY2_UNIT);
  deployment.call(mandateCall(world.mandate), NOW);
  for (const call of stepCalls(openings)) deployment.call(call, NOW);
  const c2 = Buffer.from(C2(world.mandate)).toString("hex");
  const named = identity === undefined ? c2 : identity(c2, Buffer.from(mandateCommitment(world.mandate)).toString("hex"));
  const checkpoint: ConductCheckpointV2 = {
    generation: CONDUCT_REPLAY_V2, network: "undeployed", contractAddress: deployment.address, provider: "local", guardRunId: "src-mutants", mandateCommitment: named,
    height: 0n, predecessorRoot: CONDUCT_CHAIN_GENESIS_ROOT, start: endorserUnit.genesisCursorV2(SALT), end: endorserUnit.replayCursorV2(deployment.ledger()),
    verifierKeysDigest: conductVerifierKeysDigest(keys), measurementDigest: "66".repeat(32),
  };
  const endorser = Object.assign(signerOf(ROSTER[0]!), {
    verifierKeysDigest: PINNED_KEYS, verifierKeysDigestV2: conductVerifierKeysDigest(REPLAY2_FIXTURE_KEYS),
    trustSchedule: [{ network: "undeployed", trust: TRUST, mandates: { [named]: OPERATOR.publicKey }, ended: {} }],
  });
  return module.endorseReplayCheckpoint(endorser, checkpoint, build, { ...readOf(world.mandate, deployment), operatorSignature: operatorSignature(checkpoint) })
    .then(() => "signed", (error: Error) => error.message);
}

describe("the v2 replay's src mutants are killed, with the source as the control", () => {
  it("outcome2_unprovable_as_deny: the source types non-membership as unprovable, the mutant as a denial", async () => {
    expect(await missOutcome(replayUnit), "control").toBe("unprovable");
    expect(await missOutcome(await loadMutant("outcome2_unprovable_as_deny")), "mutant survived").toBe("deny");
  });

  it("salt2_fixed: the source draws a fresh salt each time, the mutant does not", async () => {
    expect(saltsDiffer(replayUnit), "control").toBe(true);
    expect(saltsDiffer(await loadMutant("salt2_fixed")), "mutant survived").toBe(false);
  });

  it("dispatch2_v1_keys: the source refuses a v2 build under the v1 replay's keys, which the mutant signs", async () => {
    expect(await endorsement(endorserUnit, REPLAY2_FIXTURE_KEYS), "control signs the honest build").toBe("signed");
    expect(await endorsement(endorserUnit, REPLAY_FIXTURE_KEYS), "control").toBe("The replay build's verifier keys are not the pinned ones");
    expect(await endorsement(await loadMutant("dispatch2_v1_keys"), REPLAY_FIXTURE_KEYS), "mutant survived").toBe("signed");
  });

  it("endorse2_identity_c: the source refuses a v2 checkpoint that names its mandate by C, which the mutant signs", async () => {
    const byC = (_c2: string, c: string) => c;
    expect(await endorsement(endorserUnit, REPLAY2_FIXTURE_KEYS, byC), "control").toBe("The mandate given is not the one the checkpoint names");
    expect(await endorsement(await loadMutant("endorse2_identity_c"), REPLAY2_FIXTURE_KEYS, byC), "mutant survived").toBe("signed");
  });
});
