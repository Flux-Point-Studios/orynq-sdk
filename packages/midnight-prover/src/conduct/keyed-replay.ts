// A keyed build of the conduct replay contract (compactc's output with keys), checked against the package's pins, and
// the ledger 9 deploy and step calls made from it.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L9 from "@midnightntwrk/ledger-v9";
import type { ProvingKeyMaterial } from "@midnightntwrk/zkir-v2";
import type { ReplayBuild, ReplayContract } from "../conduct-replay.js";
import { stepWitnessFunctions, type StepOpening } from "./step-opening.js";

type CircuitRun = (context: runtime.CircuitContext<undefined>, statement: unknown) => { proofData: runtime.ProofData; context: runtime.CircuitContext<undefined> };

/** compactc's generated module of a keyed replay build. */
export interface KeyedReplayContract extends ReplayContract {
  readonly Contract: new (witnesses: object) => InstanceType<ReplayContract["Contract"]> & { readonly circuits: Readonly<Record<string, CircuitRun>> };
}

/** A keyed replay build: its generated contract and, per circuit, the key material compactc wrote. */
export interface KeyedReplay {
  readonly module: KeyedReplayContract;
  readonly keys: ReadonlyMap<string, ProvingKeyMaterial>;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface ReplayPins { readonly units: { readonly replay: { readonly circuits: Readonly<Record<string, { readonly zkirSha256: string }>> } } }

const replayPins = async (): Promise<ReplayPins> => JSON.parse(await readFile(new URL("../../circuits/conduct/pins.json", import.meta.url), "utf8"));

/**
 * Refuses a keyed replay build (compactc's output with keys, in `keyedBuild`) unless its circuits are exactly the
 * replay circuits `circuits/conduct/pins.json` pins and each one's ZKIR has its pinned sha256. The keys are not
 * checked here: an endorser pins their digest.
 */
export async function checkKeyedBuild(keyedBuild: string): Promise<void> {
  const pinned = (await replayPins()).units.replay.circuits;
  const built = (await readdir(resolve(keyedBuild, "zkir"))).filter(file => file.endsWith(".zkir")).map(file => file.slice(0, -".zkir".length));
  const unpinned = built.filter(name => !Object.hasOwn(pinned, name));
  if (unpinned.length > 0) throw new Error(`the keyed build holds circuits the pins do not: ${unpinned.sort().join(", ")}`);
  for (const [name, pin] of Object.entries(pinned)) {
    if (!built.includes(name)) throw new Error(`${name}: the keyed build holds no ZKIR`);
    if (sha256(await readFile(resolve(keyedBuild, `zkir/${name}.zkir`))) !== pin.zkirSha256) throw new Error(`${name}: ZKIR differs from its pin`);
  }
}

/**
 * Reads a keyed replay build and refuses it unless `checkKeyedBuild` passes and each circuit's binary IR is the one
 * in the pinned build under `pinnedBuild` (`conduct-managed/replay`, which `build:conduct` writes).
 */
export async function loadKeyedReplay(keyedBuild: string, pinnedBuild: string): Promise<KeyedReplay> {
  await checkKeyedBuild(keyedBuild);
  const read = (file: string) => readFile(resolve(keyedBuild, file));
  const module: KeyedReplayContract = await import(pathToFileURL(resolve(keyedBuild, "contract/index.js")).href);
  const keys = new Map(await Promise.all(Object.keys((await replayPins()).units.replay.circuits).map(async name => {
    const [proverKey, verifierKey, ir] = await Promise.all([read(`keys/${name}.prover`), read(`keys/${name}.verifier`), read(`zkir/${name}.bzkir`)]);
    if (sha256(ir) !== sha256(await readFile(resolve(pinnedBuild, `zkir/${name}.bzkir`)))) throw new Error(`${name}: binary IR differs from the pinned build`);
    return [name, { proverKey, verifierKey, ir }] as const;
  })));
  return { module, keys };
}

/** A keyed build as the replay build `replayDeployState` deploys. */
export const keyedBuild = ({ module, keys }: KeyedReplay): ReplayBuild =>
  ({ contract: module, verifierKeys: Object.fromEntries([...keys].map(([name, key]) => [name, key.verifierKey])) });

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
  const { circuits } = new module.Contract(stepWitnessFunctions(opening.witnesses));
  if (!Object.hasOwn(circuits, opening.circuit)) throw new Error(`the keyed build has no circuit ${opening.circuit}`);
  const context = runtime.createCircuitContext(address, "00".repeat(32), runtime.StateValue.decode(state.data.state.encode() as never), undefined);
  const { proofData, context: left } = circuits[opening.circuit]!(context, opening.statement);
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
