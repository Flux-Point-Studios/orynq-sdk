// A keyed build of the conduct replay contract (compactc's output with keys), checked against the package's pins, and
// the ledger 9 deploy and step calls made from it.
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L9 from "@midnightntwrk/ledger-v9";
import type { ProvingKeyMaterial } from "@midnightntwrk/zkir-v2";
import type { ReplayBuild, ReplayContract } from "../conduct-replay.js";
import type { ReplayCallV2 } from "./replay-v2.js";
import { stepWitnessFunctions, type StepOpening } from "./step-opening.js";

type CircuitRun = (context: runtime.CircuitContext<undefined>, ...args: unknown[]) => { proofData: runtime.ProofData; context: runtime.CircuitContext<undefined> };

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

interface ReplayPins {
  readonly files: Readonly<Record<string, string>>;
  readonly circuits: Readonly<Record<string, { readonly zkirSha256: string; readonly bzkirSha256: string }>>;
}

/** The pinned unit of each replay generation: `replay` for v1, `replay2` for v2. */
export type ReplayUnit = "replay" | "replay2";

async function replayPins(unit: ReplayUnit): Promise<ReplayPins> {
  if (unit !== "replay" && unit !== "replay2") throw new TypeError("Invalid replay unit");
  return JSON.parse(await readFile(new URL("../../circuits/conduct/pins.json", import.meta.url), "utf8")).units[unit];
}

const CONTRACT = "contract/index.js";
const RUNTIME_IMPORT = "from '@midnight-ntwrk/compact-runtime';";
const SOURCE_MAP_COMMENT = /\n\/\/# sourceMappingURL=[^\n]*\n?$/;

/** A keyed build's generated files and each pinned circuit's binary IR, read once, as `checkKeyedBuild` verifies them. */
interface KeyedBytes {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly circuits: ReadonlyMap<string, Uint8Array>;
}

async function readVerified(keyedBuild: string, pins: ReplayPins): Promise<KeyedBytes> {
  const built = (await readdir(resolve(keyedBuild, "zkir"))).filter(file => file.endsWith(".zkir")).map(file => file.slice(0, -".zkir".length));
  const unpinned = built.filter(name => !Object.hasOwn(pins.circuits, name));
  if (unpinned.length > 0) throw new Error(`the keyed build holds circuits the pins do not: ${unpinned.sort().join(", ")}`);
  const read = (file: string, absent: string) => readFile(resolve(keyedBuild, file)).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "ENOENT" ? new Error(absent) : error;
  });
  const files = new Map<string, Uint8Array>();
  for (const [file, pin] of Object.entries(pins.files)) {
    const bytes = await read(file, `the keyed build holds no ${file}`);
    if (sha256(bytes) !== pin) throw new Error(`${file} differs from its pin`);
    files.set(file, bytes);
  }
  const circuits = new Map<string, Uint8Array>();
  for (const [name, pin] of Object.entries(pins.circuits)) {
    if (!built.includes(name)) throw new Error(`${name}: the keyed build holds no ZKIR`);
    const zkir = await read(`zkir/${name}.zkir`, `${name}: the keyed build holds no ZKIR`);
    if (sha256(zkir) !== pin.zkirSha256) throw new Error(`${name}: ZKIR differs from its pin`);
    const ir = await read(`zkir/${name}.bzkir`, `${name}: the keyed build holds no binary IR`);
    if (sha256(ir) !== pin.bzkirSha256) throw new Error(`${name}: binary IR differs from its pin`);
    circuits.set(name, ir);
  }
  return { files, circuits };
}

/**
 * Refuses a keyed replay build (compactc's output with keys, in `keyedBuild`) unless its circuits are exactly the
 * circuits `circuits/conduct/pins.json` pins for `unit` (the v1 replay unless named), each one's ZKIR and binary IR have
 * their pinned sha256, and its generated contract code (`contract/index.js`, `compiler/contract-info.json`) matches its
 * pins. The keys are not checked here: an endorser pins their digest.
 */
export async function checkKeyedBuild(keyedBuild: string, unit: ReplayUnit = "replay"): Promise<void> {
  await readVerified(keyedBuild, await replayPins(unit));
}

// Imports the verified contract code from a private copy, its one runtime import pointed at this package's
// compact-runtime and its source map comment dropped (the map stays behind), so what runs is what was hashed whatever
// the build's directory holds later.
async function importVerified(contract: Uint8Array): Promise<KeyedReplayContract> {
  const text = Buffer.from(contract).toString("utf8");
  if (text.split(RUNTIME_IMPORT).length !== 2) throw new Error(`${CONTRACT} does not import compact-runtime exactly once`);
  const runtimeUrl = pathToFileURL(createRequire(import.meta.url).resolve("@midnight-ntwrk/compact-runtime")).href;
  const dir = await mkdtemp(join(tmpdir(), "orynq-keyed-replay-"));
  try {
    const copy = join(dir, "index.mjs");
    const code = text.replace(RUNTIME_IMPORT, `from ${JSON.stringify(runtimeUrl)};`).replace(SOURCE_MAP_COMMENT, "");
    await writeFile(copy, code, { mode: 0o600 });
    return await import(pathToFileURL(copy).href);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Reads a keyed replay build once, refuses it unless `checkKeyedBuild`'s checks pass on the bytes read, and returns
 * the contract imported from exactly those bytes with each circuit's key material.
 */
export async function loadKeyedReplay(keyedBuild: string, unit: ReplayUnit = "replay"): Promise<KeyedReplay> {
  const verified = await readVerified(keyedBuild, await replayPins(unit));
  const contract = verified.files.get(CONTRACT);
  if (contract === undefined) throw new Error(`the pins name no ${CONTRACT}`);
  const keys = new Map(await Promise.all([...verified.circuits].map(async ([name, ir]) => {
    const [proverKey, verifierKey] = await Promise.all([readFile(resolve(keyedBuild, `keys/${name}.prover`)), readFile(resolve(keyedBuild, `keys/${name}.verifier`))]);
    return [name, { proverKey, verifierKey, ir }] as const;
  })));
  return { module: await importVerified(contract), keys };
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
  keyed: KeyedReplay, networkId: string, address: string, state: L9.ContractState, opening: StepOpening, parameters: L9.LedgerParameters, ttl: Date,
): { tx: L9.UnprovenTransaction; after: Record<string, unknown> } {
  return replayCircuitCall(keyed, networkId, address, state, { circuit: opening.circuit, witnesses: opening.witnesses, args: [opening.statement] }, parameters, ttl);
}

/**
 * The unproven ledger 9 call of any replay circuit (a v2 step, a v2 mandate opening) against the replay held at
 * `address` in `state`, run in JS at `blockTime` (seconds; the call's own time unless given), and the ledger it leaves.
 */
export function replayCircuitCall(
  { module }: KeyedReplay, networkId: string, address: string, state: L9.ContractState, call: ReplayCallV2, parameters: L9.LedgerParameters, ttl: Date,
  blockTime?: bigint,
): { tx: L9.UnprovenTransaction; after: Record<string, unknown> } {
  const operation = state.operation(call.circuit);
  if (!operation) throw new Error(`the replay at ${address} has no operation ${call.circuit}`);
  const { circuits } = new module.Contract(stepWitnessFunctions(call.witnesses));
  if (!Object.hasOwn(circuits, call.circuit)) throw new Error(`the keyed build has no circuit ${call.circuit}`);
  const context = runtime.createCircuitContext(address, "00".repeat(32), runtime.StateValue.decode(state.data.state.encode() as never), undefined,
    undefined, undefined, blockTime === undefined ? undefined : Number(blockTime));
  const { proofData, context: left } = circuits[call.circuit]!(context, ...call.args);
  // The partition re-runs the transcript's queries, a block-time comparison among them, at the run's own block time.
  const query = new L9.QueryContext(state.data, address);
  query.block = { ...query.block, secondsSinceEpoch: context.currentQueryContext.block.secondsSinceEpoch };
  const contractCall = new L9.PrePartitionContractCall(address, call.circuit, operation,
    new L9.PreTranscript(query, proofData.publicTranscript as never),
    proofData.privateTranscriptOutputs as never, proofData.input as never, proofData.output as never,
    L9.communicationCommitmentRandomness(), call.circuit);
  const tx = L9.Transaction.fromParts(networkId).addCalls({ tag: "first" }, [contractCall], parameters, ttl);
  return { tx, after: module.ledger(left.currentQueryContext.state as never) };
}

/** The replay's ledger as `state` holds it. */
export const replayLedger = ({ module }: KeyedReplay, state: L9.ContractState): Record<string, unknown> =>
  module.ledger(runtime.StateValue.decode(state.data.state.encode() as never));
