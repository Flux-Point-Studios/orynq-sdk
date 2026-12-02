import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as ledger from "@midnightntwrk/ledger-v8";
import { provingProvider } from "@midnightntwrk/zkir-v2";
import { runCase, STEP_FIXTURE, stepOpeningOf, stepWitnessFunctions, worldOf } from "./conduct/steps.js";
import type { UnitModule } from "./conduct/harness.js";
import { genesisCheckpoint, replayArguments } from "./conduct/replay.js";

const [buildArgument, paramsArgument] = process.argv.slice(2);
assert(buildArgument && paramsArgument, "supply keyed Compact output and the local proving parameter directory");
const native = process.env.ORYNQ_MIDNIGHT_NATIVE_VERIFIER;
assert(native, "ORYNQ_MIDNIGHT_NATIVE_VERIFIER must name the local Rust verifier");
const build = resolve(buildArgument);
const read = (file: string) => readFile(resolve(build, file));
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const module: UnitModule = await import(pathToFileURL(resolve(build, "contract/index.js")).href);
const pins = JSON.parse(await readFile(resolve(import.meta.dirname, "../circuits/conduct/pins.json"), "utf8"));
const checksums = await readFile(resolve(import.meta.dirname, "../../../tools/compactc/compactc.sha256"), "utf8");
const parameterHashes = new Map([...checksums.matchAll(/^([a-f0-9]{64}) {2}bls_midnight_2p(\d+)$/gm)].map(([, digest, k]) => [k, digest]));

const example = STEP_FIXTURE.cases.find(entry => entry.name === "cumulative")!;
const openings = (await runCase(example, 0)).map(event => stepOpeningOf(event, worldOf(example)));
const keys = new Map(await Promise.all(Object.keys(pins.units.replay.circuits).map(async name => {
  assert.equal(hash(await read(`zkir/${name}.zkir`)), pins.units.replay.circuits[name].zkirSha256);
  const irFile = `zkir/${name}.bzkir`;
  const [proverKey, verifierKey, ir] = await Promise.all([read(`keys/${name}.prover`), read(`keys/${name}.verifier`), read(irFile)]);
  assert.equal(hash(ir), hash(await readFile(resolve(import.meta.dirname, "../conduct-managed/replay", irFile))), "binary IR differs from the pinned build");
  return [name, { proverKey, verifierKey, ir }] as const;
})));
const provider = provingProvider({
  lookupKey: async name => keys.get(name),
  getParams: async k => {
    const bytes = await readFile(resolve(paramsArgument, `bls_midnight_2p${k}`));
    assert.equal(hash(bytes), parameterHashes.get(String(k)), "proving parameter digest");
    return bytes;
  },
});

const coin = ledger.sampleCoinPublicKey();
const [first] = openings;
const initial = new module.Contract(stepWitnessFunctions(first.witnesses));
const initialState = (initial.initialState as (...args: unknown[]) => ReturnType<typeof initial.initialState>)(
  runtime.createConstructorContext(undefined, coin),
  ...replayArguments(genesisCheckpoint(first.statement.atoms as Uint8Array, openings.map(opening => opening.statement.rollAfter as Uint8Array))),
);
const template = ledger.ContractState.deserialize(initialState.currentContractState.serialize());
for (const [name, key] of keys) {
  const operation = new ledger.ContractOperation();
  operation.verifierKey = key.verifierKey;
  template.setOperation(name, operation);
}
const deploy = new ledger.ContractDeploy(template);
const now = new Date();
const seconds = BigInt(Math.floor(now.getTime() / 1000));
const deadline = new Date(now.getTime() + 3_000_000);
const block = { secondsSinceEpoch: seconds, secondsSinceEpochErr: 0, parentBlockHash: "0".repeat(64), lastBlockTime: seconds - 1n };
const strict = new ledger.WellFormedStrictness();
strict.enforceBalancing = false;
const cost = ledger.CostModel.initialCostModel();
let state = ledger.LedgerState.blank("undeployed");

function apply(tx: ledger.FinalizedTransaction) {
  return state.apply(tx.wellFormed(state, strict, now), new ledger.TransactionContext(state, block));
}

const deployment = ledger.Transaction.fromParts("undeployed", undefined, undefined, ledger.Intent.new(deadline).addDeploy(deploy));
const [deployed, deploymentResult] = apply((await deployment.prove(provider, cost)).bind());
assert.equal(deploymentResult.type, "success");
state = deployed;
const receipt: Array<{ circuit: string; transactionHash: string; nextSequence: string; native: string }> = [];
let finalTx: ledger.FinalizedTransaction | undefined;

async function verifyProof(tx: ledger.FinalizedTransaction, circuit: string, before: ledger.ContractState, checkTampering: boolean) {
  const bytes = Buffer.from(tx.serialize());
  const directory = await mkdtemp(resolve(tmpdir(), "conduct-replay-native-"));
  try {
    const registry = resolve(directory, "registry.json");
    const id = "conduct-replay-v1-" + circuit;
    await Promise.all([
      writeFile(resolve(directory, "predecessor.bin"), before.serialize()),
      writeFile(resolve(directory, "circuit.verifier"), keys.get(circuit)!.verifierKey),
      writeFile(registry, JSON.stringify({ version: 1, circuits: { [id]: {
        entryPoint: circuit, verifierKeyPath: "circuit.verifier", initialContractStatePath: "predecessor.bin",
      } } })),
    ]);
    const referenceStateBase64 = Buffer.from(state.serialize()).toString("base64");
    const verify = (transaction: Buffer) => {
      const result = spawnSync(native!, ["--registry", registry], { timeout: 60_000, encoding: "utf8",
        input: JSON.stringify({ circuitId: id, referenceStateBase64, transactionBase64: transaction.toString("base64") }) });
      assert.equal(result.status, 0, "native verifier failed");
      return JSON.parse(result.stdout) as { valid: boolean; code: string };
    };
    assert.deepEqual(verify(bytes), { valid: true, code: "verified" });
    if (checkTampering) {
      const [action] = [...(tx.intents?.values() ?? [])].flatMap(intent => intent.actions);
      assert(action instanceof ledger.ContractCall);
      const tagged = Buffer.from(action.proof.serialize());
      const firstColon = tagged.indexOf(":");
      const endOfTag = tagged.indexOf(":", firstColon + 1);
      assert(firstColon > 0 && endOfTag > firstColon);
      const proof = tagged.subarray(endOfTag + 1);
      const offset = bytes.indexOf(proof);
      assert(offset > 0 && bytes.indexOf(proof, offset + 1) === -1);
      const altered = Buffer.from(bytes);
      const index = offset + proof.length - 1;
      altered[index] = altered[index]! ^ 1;
      assert.deepEqual(verify(altered), { valid: false, code: "invalid-proof" });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

for (const [index, opening] of openings.entries()) {
  const before = state.index(deploy.address);
  assert(before);
  const contract = new module.Contract(stepWitnessFunctions(opening.witnesses));
  const context = runtime.createCircuitContext(deploy.address, coin, runtime.StateValue.decode(before.data.state.encode()), undefined);
  const data = contract.circuits[opening.circuit](context, opening.statement).proofData;
  const call = new ledger.PrePartitionContractCall(deploy.address, opening.circuit, before.operation(opening.circuit)!,
    new ledger.PreTranscript(new ledger.QueryContext(before.data, deploy.address), data.publicTranscript as never),
    data.privateTranscriptOutputs as never, data.input as never, data.output as never,
    ledger.communicationCommitmentRandomness(), opening.circuit);
  const unproven = ledger.Transaction.fromParts("undeployed").addCalls({ tag: "first" }, [call], ledger.LedgerParameters.initialParameters(), deadline);
  finalTx = (await unproven.prove(provider, cost)).bind();
  await verifyProof(finalTx, opening.circuit, before, index === 0);
  const [next, result] = apply(ledger.Transaction.deserialize("signature", "proof", "binding", finalTx.serialize()));
  assert.equal(result.type, "success", opening.circuit);
  state = next;
  const after = state.index(deploy.address);
  assert(after);
  const checkpoint = module.ledger(runtime.StateValue.decode(after.data.state.encode()));
  assert.equal(checkpoint.nextSequence, BigInt(index + 1));
  assert.deepEqual(checkpoint.latestRoot, opening.statement.rollAfter);
  assert.equal(checkpoint.spent, [4n, 9n, 9n][index]);
  assert.equal(checkpoint.complete, index + 1 === openings.length);
  receipt.push({ circuit: opening.circuit, transactionHash: finalTx.transactionHash(), nextSequence: String(checkpoint.nextSequence), native: "verified" });
  console.log(`${opening.circuit} applied at position ${index} with a native-verified proof`);
}
assert(finalTx);
const finalState = hash(state.serialize());
let replayResult: string;
try {
  const [reapplied, result] = apply(finalTx);
  replayResult = result.type;
  const before = state.index(deploy.address)!;
  const after = reapplied.index(deploy.address)!;
  assert.equal(hash(before.serialize()), hash(after.serialize()), "replay changed contract state");
} catch (error) {
  if (!(error instanceof Error) || error instanceof assert.AssertionError) throw error;
  replayResult = error.message;
}
assert.notEqual(replayResult, "success");
assert.equal(hash(state.serialize()), finalState);
console.log(JSON.stringify({ proofProfile: "conduct-replay-v1", environment: "local-ledger-v8", calls: receipt, replayResult, finalState }));
