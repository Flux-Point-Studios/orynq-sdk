import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L9 from "@midnightntwrk/ledger-v9";
import type { ProvingKeyMaterial } from "@midnightntwrk/zkir-v2";
import type { UnitModule } from "./harness.js";
import { stepWitnessFunctions, type StepOpening } from "./steps.js";

/** The replay checkpoint a deployment pins: the mandate atoms, the genesis rolling root and up to three target roots. */
export interface ReplayCheckpoint {
  readonly atoms: Uint8Array;
  readonly genesis: Uint8Array;
  readonly targets: readonly Uint8Array[];
}

/** A keyed replay build: its generated contract and, per circuit, the key material compactc wrote. */
export interface KeyedReplay {
  readonly module: UnitModule;
  readonly keys: ReadonlyMap<string, ProvingKeyMaterial>;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Reads a keyed replay build (compactc's output with keys) and refuses it unless each circuit's ZKIR matches the pins
 * and its binary IR the pinned build under `pinnedBuild`.
 */
export async function loadKeyedReplay(keyedBuild: string, pinnedBuild: string, pins: { units: { replay: { circuits: Record<string, { zkirSha256: string }> } } }): Promise<KeyedReplay> {
  const read = (file: string) => readFile(resolve(keyedBuild, file));
  const module: UnitModule = await import(pathToFileURL(resolve(keyedBuild, "contract/index.js")).href);
  const keys = new Map(await Promise.all(Object.entries(pins.units.replay.circuits).map(async ([name, pin]) => {
    if (sha256(await read(`zkir/${name}.zkir`)) !== pin.zkirSha256) throw new Error(`${name}: ZKIR differs from its pin`);
    const [proverKey, verifierKey, ir] = await Promise.all([read(`keys/${name}.prover`), read(`keys/${name}.verifier`), read(`zkir/${name}.bzkir`)]);
    if (sha256(ir) !== sha256(await readFile(resolve(pinnedBuild, `zkir/${name}.bzkir`)))) throw new Error(`${name}: binary IR differs from the pinned build`);
    return [name, { proverKey, verifierKey, ir }] as const;
  })));
  return { module, keys };
}

/** The ledger 9 contract state a replay deployment creates: the constructor's state with each circuit's verifier key. */
export function replayInitialState({ module, keys }: KeyedReplay, checkpoint: ReplayCheckpoint, first: StepOpening): L9.ContractState {
  if (checkpoint.targets.length < 1 || checkpoint.targets.length > 3) throw new Error("a replay checkpoint pins one to three target roots");
  const padded = [...checkpoint.targets, ...Array.from({ length: 3 - checkpoint.targets.length }, () => new Uint8Array(32))];
  const contract = new module.Contract(stepWitnessFunctions(first.witnesses));
  const constructed = (contract.initialState as (...args: unknown[]) => { currentContractState: runtime.ContractState })(
    runtime.createConstructorContext(undefined, "00".repeat(32)), checkpoint.atoms, checkpoint.genesis, padded, BigInt(checkpoint.targets.length),
  );
  const state = new L9.ContractState();
  state.data = new L9.ChargedState(L9.StateValue.decode(constructed.currentContractState.data.state.encode() as never));
  for (const [name, key] of keys) {
    const operation = new L9.ContractOperation();
    operation.verifierKey = key.verifierKey;
    state.setOperation(name, operation);
  }
  return state;
}

/** The unproven ledger 9 transaction that deploys `state`, and the deployment it carries. */
export function replayDeploy(networkId: string, state: L9.ContractState, ttl: Date): { tx: L9.UnprovenTransaction; deploy: L9.ContractDeploy } {
  const deploy = new L9.ContractDeploy(state);
  return { tx: L9.Transaction.fromParts(networkId, undefined, undefined, L9.Intent.new(ttl).addDeploy(deploy)), deploy };
}

/**
 * The unproven ledger 9 call of `opening`'s circuit against the replay held at `address` in `state`, partitioned with the
 * chain's `parameters`, and the replay's ledger as the call leaves it.
 */
export function replayCall(
  { module }: KeyedReplay, networkId: string, address: string, state: L9.ContractState, opening: StepOpening, parameters: L9.LedgerParameters, ttl: Date,
): { tx: L9.UnprovenTransaction; after: Record<string, unknown> } {
  const operation = state.operation(opening.circuit);
  if (!operation) throw new Error(`the replay at ${address} has no operation ${opening.circuit}`);
  const contract = new module.Contract(stepWitnessFunctions(opening.witnesses)) as unknown as { circuits: Record<string, (context: unknown, statement: unknown) => { proofData: runtime.ProofData; context: runtime.CircuitContext<unknown> }> };
  const context = runtime.createCircuitContext(address, "00".repeat(32), runtime.StateValue.decode(state.data.state.encode() as never), undefined);
  const { proofData, context: left } = contract.circuits[opening.circuit]!(context, opening.statement);
  const call = new L9.PrePartitionContractCall(address, opening.circuit, operation,
    new L9.PreTranscript(new L9.QueryContext(state.data, address), proofData.publicTranscript as never),
    proofData.privateTranscriptOutputs as never, proofData.input as never, proofData.output as never,
    L9.communicationCommitmentRandomness(), opening.circuit);
  const tx = L9.Transaction.fromParts(networkId).addCalls({ tag: "first" }, [call], parameters, ttl);
  return { tx, after: module.ledger(left.currentQueryContext.state as never) };
}

/** The replay's ledger as `state` holds it. */
export const replayLedger = ({ module }: KeyedReplay, state: L9.ContractState): Record<string, unknown> =>
  module.ledger(runtime.StateValue.decode(state.data.state.encode() as never));
