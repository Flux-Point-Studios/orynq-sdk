import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L9 from "@midnightntwrk/ledger-v9";
import { provingProvider } from "@midnightntwrk/zkir-v2";
import { runCase, STEP_FIXTURE, stepOpeningOf, worldOf } from "./conduct/steps.js";
import { replayDeployState } from "../src/conduct-replay.js";
import { keyedBuild, loadKeyedReplay, replayCall, replayDeploy } from "./conduct/replay-ledger9.js";
import { genesisCheckpoint } from "./conduct/replay.js";

// Ledger 9 rehearsal of the conduct replay: the keyed build is deployed and each step called, with a real k=17 proof,
// on a local ledger 9 state, and a replayed call is refused without changing the checkpoint. The ledger's WASM build
// does not verify contract proofs, so a proof's validity is the node's check (validateOnNode), not this one's.
const [buildArgument, paramsArgument] = process.argv.slice(2);
assert(buildArgument && paramsArgument, "supply keyed Compact output and the local proving parameter directory");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const pins = JSON.parse(await readFile(resolve(import.meta.dirname, "../circuits/conduct/pins.json"), "utf8"));
const checksums = await readFile(resolve(import.meta.dirname, "../../../tools/compactc/compactc.sha256"), "utf8");
const parameterHashes = new Map([...checksums.matchAll(/^([a-f0-9]{64}) {2}bls_midnight_2p(\d+)$/gm)].map(([, digest, k]) => [k, digest]));
const replay = await loadKeyedReplay(resolve(buildArgument), resolve(import.meta.dirname, "../conduct-managed/replay"), pins);
const zkir = provingProvider({
  lookupKey: async name => replay.keys.get(name),
  getParams: async k => {
    const bytes = await readFile(resolve(paramsArgument, `bls_midnight_2p${k}`));
    assert.equal(hash(bytes), parameterHashes.get(String(k)), "proving parameter digest");
    return bytes;
  },
});
const provider: L9.ProvingProvider = { check: (p, l) => zkir.check(p, l), prove: (p, l, o) => zkir.prove(p, l, o), lookupKey: async name => replay.keys.get(name) };

const example = STEP_FIXTURE.cases.find(entry => entry.name === "cumulative")!;
const openings = (await runCase(example, 0)).map(event => stepOpeningOf(event, worldOf(example)));
const [first] = openings;
const checkpoint = genesisCheckpoint(first!.statement.atoms as Uint8Array, openings.map(o => o.statement.rollAfter as Uint8Array));

const network = "undeployed";
const now = new Date();
const seconds = BigInt(Math.floor(now.getTime() / 1000));
const ttl = new Date(now.getTime() + 600_000);
const block = { secondsSinceEpoch: seconds, secondsSinceEpochErr: 0, parentBlockHash: "0".repeat(64), lastBlockTime: seconds - 1n };
const strict = new L9.WellFormedStrictness();
strict.enforceBalancing = false;
const cost = L9.CostModel.initialCostModel();
const parameters = L9.LedgerParameters.initialParameters();
let state = L9.LedgerState.blank(network);
const apply = (tx: L9.FinalizedTransaction) => state.apply(tx.wellFormed(state, strict, now), new L9.TransactionContext(state, block));

const { tx: deployment, deploy } = replayDeploy(network, replayDeployState(9, keyedBuild(replay), checkpoint), ttl);
const [deployed, deployResult] = apply((await deployment.prove(provider, cost)).bind());
assert.equal(deployResult.type, "success");
state = deployed;
const address = String(deploy.address);
const calls: Array<{ circuit: string; transactionHash: string; nextSequence: string }> = [];
let last: L9.FinalizedTransaction | undefined;

for (const [index, opening] of openings.entries()) {
  const before = state.index(address);
  assert(before);
  const { tx } = replayCall(replay, network, address, before, opening, parameters, ttl);
  const final = (await tx.prove(provider, cost)).bind();
  const bytes = final.serialize();
  const [next, result] = apply(L9.Transaction.deserialize("signature", "proof", "binding", bytes));
  assert.equal(result.type, "success", opening.circuit);
  state = next;
  const after = replay.module.ledger(runtime.StateValue.decode(state.index(address)!.data.state.encode() as never)) as Record<string, unknown>;
  assert.equal(after.nextSequence, BigInt(index + 1));
  assert.deepEqual(after.latestRoot, opening.statement.rollAfter);
  assert.equal(after.spent, [4n, 9n, 9n][index]);
  assert.equal(after.complete, index + 1 === openings.length);
  calls.push({ circuit: opening.circuit, transactionHash: final.transactionHash(), nextSequence: String(after.nextSequence) });
  last = final;
  console.log(`${opening.circuit} applied at position ${index} with a real proof`);
}
assert(last);
const settled = hash(state.serialize());
let replayResult: string;
try {
  const [, result] = apply(last);
  replayResult = result.type;
} catch (error) {
  if (!(error instanceof Error) || error instanceof assert.AssertionError) throw error;
  replayResult = error.message;
}
assert.notEqual(replayResult, "success");
assert.equal(hash(state.serialize()), settled);
console.log(JSON.stringify({ proofProfile: "conduct-replay-v1", environment: "local-ledger-v9", address, calls, replayResult, finalState: settled }));
