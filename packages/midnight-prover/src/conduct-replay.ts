// The conduct replay contract's deploy state and the endorser-side signer of its checkpoints. A Midnight deploy runs no
// proof, so the deployer chooses the whole initial state; the signer accepts a deployment only when its initial state is,
// byte for byte, what the pinned constructor produces for the checkpoint, so every later state is a proven circuit call.
// Every caller input is copied once at the entry and only the copy is read after.
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L8 from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import { taggedLedger } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import {
  conductCheckpointBodyDigest, conductCheckpointDigest, conductCheckpointSigners, conductCursorsEqual, conductOperatorSigned, requireConductContinuation,
  conductVerifierKeysDigest, decodeMandate, encodeMandate, mandateAtomsCommitment, mandateCommitmentHex, snapshotBytes, snapshotConductCheckpoint,
  snapshotConductCursor, snapshotConductLink, snapshotConductSigner, snapshotConductTrustSchedule, snapshotList, snapshotRecord,
  type ConductCheckpointLink, type ConductCheckpointSignature, type ConductCheckpointV1, type ConductReplayCursor, type ConductSigner,
  type ConductTrustSchedule, type MandateV1,
} from "@fluxpointstudios/orynq-sdk-conduct";

/**
 * The replay checkpoint a deployment pins: the mandate atoms commitment, its height and predecessor root in the
 * mandate's chain, the cursor it starts at and one to three target roots.
 */
export interface ReplayCheckpoint {
  readonly atoms: Uint8Array;
  readonly height: bigint;
  readonly predecessor: string;
  readonly start: ConductReplayCursor;
  readonly targets: readonly Uint8Array[];
}

function snapshotReplayCheckpoint(source: ReplayCheckpoint): ReplayCheckpoint {
  const fields = snapshotRecord(source, ["atoms", "height", "predecessor", "start", "targets"], "Invalid replay checkpoint");
  const targets = snapshotList(fields.targets, "Invalid replay targets", 3).map(target => snapshotBytes(target, "Invalid replay target"));
  if (typeof fields.height !== "bigint" || typeof fields.predecessor !== "string" || targets.length < 1) throw new TypeError("Invalid replay checkpoint");
  return Object.freeze({
    atoms: snapshotBytes(fields.atoms, "Invalid replay atoms"), height: fields.height, predecessor: fields.predecessor,
    start: snapshotConductCursor(fields.start as ConductReplayCursor), targets: Object.freeze(targets),
  });
}

// The replay constructor's arguments for a snapshotted checkpoint.
function replayArguments(checkpoint: ReplayCheckpoint): unknown[] {
  const padded = [...checkpoint.targets, ...Array.from({ length: 3 - checkpoint.targets.length }, () => new Uint8Array(32))];
  const { traceRoot, ...counters } = checkpoint.start;
  return [checkpoint.atoms, checkpoint.height, Buffer.from(checkpoint.predecessor, "hex"), { traceRoot: Buffer.from(traceRoot, "hex"), ...counters },
    padded, BigInt(checkpoint.targets.length)];
}

/** The cursor a replay's ledger holds in its working fields. */
export const replayCursor = (held: Record<string, unknown>): ConductReplayCursor => ({
  traceRoot: Buffer.from(held.latestRoot as Uint8Array).toString("hex"), nextGuardSequence: held.nextSequence as bigint,
  nextTraceSequence: held.nextTraceSequence as bigint, windowIndex: held.windowIndex as bigint, spent: held.spent as bigint,
  lastTimestamp: held.lastTimestamp as bigint, lastGuardClock: held.lastGuardClock as bigint,
});

/** compactc's generated module of the replay contract. */
export interface ReplayContract {
  readonly Contract: new (witnesses: object) => {
    initialState(context: runtime.ConstructorContext<undefined>, ...args: unknown[]): { readonly currentContractState: runtime.ContractState };
  };
  readonly ledger: (state: runtime.StateValue) => Record<string, unknown>;
}

/**
 * A replay build as its endorser compiled it from the pinned sources: the generated contract and each circuit's verifier
 * key. The keys' `conductVerifierKeysDigest` is what the endorser pins.
 */
export interface ReplayBuild {
  readonly contract: ReplayContract;
  readonly verifierKeys: Readonly<Record<string, Uint8Array>>;
}

function snapshotBuild(source: ReplayBuild): ReplayBuild {
  const fields = snapshotRecord(source, ["contract", "verifierKeys"], "Invalid replay build");
  if (typeof fields.contract !== "object" || fields.contract === null || typeof fields.verifierKeys !== "object" || fields.verifierKeys === null) {
    throw new TypeError("Invalid replay build");
  }
  const { Contract, ledger } = fields.contract as ReplayContract;
  if (typeof Contract !== "function" || typeof ledger !== "function") throw new TypeError("Invalid replay contract");
  const keys: Readonly<Record<string, unknown>> = { ...fields.verifierKeys };
  const verifierKeys = Object.freeze(Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, snapshotBytes(key, "Invalid verifier key")])));
  return Object.freeze({ contract: Object.freeze({ Contract, ledger }), verifierKeys });
}

/** The Midnight ledger a deployment is on. */
export type ReplayLedger = 8 | 9;

// Ledger 8 and Ledger 9 share the shape of every class used here; Ledger 8's are used through Ledger 9's types.
const LEDGERS: Readonly<Record<ReplayLedger, typeof L9>> = { 8: L8 as unknown as typeof L9, 9: L9 };

// The constructor reads no witness, but a contract instance requires a function for each.
const NO_WITNESSES = new Proxy({}, { get: () => () => { throw new Error("the replay constructor reads no witness"); } });

const ledgerOf = (contract: ReplayContract, state: L9.ContractState) => contract.ledger(runtime.StateValue.decode(state.data.state.encode() as never));

function deployStateOf(lib: typeof L9, build: ReplayBuild, checkpoint: ReplayCheckpoint): L9.ContractState {
  const constructed = new build.contract.Contract(NO_WITNESSES).initialState(runtime.createConstructorContext(undefined, "00".repeat(32)), ...replayArguments(checkpoint));
  const state = new lib.ContractState();
  state.data = new lib.ChargedState(lib.StateValue.decode(constructed.currentContractState.data.state.encode() as never));
  for (const [name, key] of Object.entries(build.verifierKeys)) {
    const operation = new lib.ContractOperation();
    operation.verifierKey = key;
    state.setOperation(name, operation);
  }
  state.maintenanceAuthority = new lib.ContractMaintenanceAuthority([], 1, 0n);
  return state;
}

/**
 * The contract state the pinned replay constructor deploys for `checkpoint` on `ledger`: the constructor's ledger, each
 * of `build`'s circuits under its verifier key and nothing else, and a maintenance authority that can sign nothing
 * (no committee, threshold 1, counter 0).
 */
export function replayDeployState(ledger: 8, build: ReplayBuild, checkpoint: ReplayCheckpoint): L8.ContractState;
export function replayDeployState(ledger: 9, build: ReplayBuild, checkpoint: ReplayCheckpoint): L9.ContractState;
export function replayDeployState(ledger: ReplayLedger, build: ReplayBuild, checkpoint: ReplayCheckpoint): L8.ContractState | L9.ContractState;
export function replayDeployState(ledger: ReplayLedger, build: ReplayBuild, checkpoint: ReplayCheckpoint): L8.ContractState | L9.ContractState {
  const lib = LEDGERS[ledger];
  if (lib === undefined) throw new TypeError("Invalid replay ledger");
  return deployStateOf(lib, snapshotBuild(build), snapshotReplayCheckpoint(checkpoint));
}

/**
 * One roster key's signing side, with what it pins: the replay build's verifier keys digest, the trust schedule whose
 * current (last) epoch it endorses under (every endorser and verifier pins the identical schedule), and for each mandate
 * commitment it serves the operator's Ed25519 public key. Its claim records the checkpoint's body digest at each position.
 */
export interface ConductEndorser extends ConductSigner {
  readonly verifierKeysDigest: string;
  readonly trustSchedule: ConductTrustSchedule;
  readonly operators: Readonly<Record<string, string>>;
}

function snapshotEndorser(source: ConductEndorser) {
  const signer = snapshotConductSigner(source);
  const { verifierKeysDigest, trustSchedule, operators } = source;
  if (typeof verifierKeysDigest !== "string" || typeof operators !== "object" || operators === null) throw new TypeError("Invalid endorser");
  const pinned: Readonly<Record<string, unknown>> = { ...operators };
  if (Object.values(pinned).some(key => typeof key !== "string")) throw new TypeError("Invalid endorser operators");
  return Object.freeze({
    ...signer, verifierKeysDigest, schedule: snapshotConductTrustSchedule(trustSchedule), operators: Object.freeze(pinned) as Readonly<Record<string, string>>,
  });
}

/**
 * What an endorser read for a checkpoint, each from a finalized block: the transaction that deployed the checkpoint's
 * contract and the contract's state at its address now, each read with the ledger its own header names. With them, the
 * mandate the checkpoint names, the mandate operator's signature over the checkpoint's body (`authorizeConductCheckpoint`),
 * and its predecessor with that checkpoint's endorsements (null at height 0).
 */
export interface ReplayEndorsementEvidence {
  readonly mandate: MandateV1;
  readonly deployTransaction: Uint8Array;
  readonly contractState: Uint8Array;
  readonly operatorSignature: string;
  readonly predecessor: ConductCheckpointLink | null;
}

function snapshotEvidence(source: ReplayEndorsementEvidence, schedule: ConductTrustSchedule): ReplayEndorsementEvidence {
  const fields = snapshotRecord(source, ["mandate", "deployTransaction", "contractState", "operatorSignature", "predecessor"], "Invalid endorsement evidence");
  if (typeof fields.operatorSignature !== "string") throw new TypeError("Invalid operator signature");
  return Object.freeze({
    // One encoding of the caller's mandate, read once, decoded back to a plain mandate.
    mandate: decodeMandate(encodeMandate(fields.mandate as MandateV1)),
    deployTransaction: snapshotBytes(fields.deployTransaction, "Invalid deploy transaction"),
    contractState: snapshotBytes(fields.contractState, "Invalid contract state"),
    operatorSignature: fields.operatorSignature,
    predecessor: fields.predecessor === null ? null : snapshotConductLink(fields.predecessor as ConductCheckpointLink, schedule),
  });
}

// The ledger a serialized value was written by, from its header tag: Ledger 8 or Ledger 9, else refused.
function ledgerByTag(bytes: Uint8Array, kind: "transaction" | "contract-state"): { lib: typeof L9; version: ReplayLedger } {
  const { tag, ledger } = taggedLedger(bytes, kind);
  const version = ledger === (L8 as unknown) ? 8 : ledger === (L9 as unknown) ? 9 : undefined;
  if (version === undefined) throw new Error(`The ${kind} header ${tag} is not one a replay ledger writes`);
  return { lib: LEDGERS[version], version };
}

// Refuses a deployment of `checkpoint` whose initial state is not, in the ledger's own serialization, the one the
// pinned constructor deploys for it, or whose current state is not that replay completed at the checkpoint's end with
// no maintenance update ever applied and none signable. Every argument is a snapshot.
function requireDeployment(checkpoint: ConductCheckpointV1, build: ReplayBuild, evidence: ReplayEndorsementEvidence): void {
  const { lib, version } = ledgerByTag(evidence.deployTransaction, "transaction");
  const transaction = lib.Transaction.deserialize("signature", "proof", "binding", evidence.deployTransaction);
  const deploys = [...(transaction.intents?.values() ?? [])].flatMap(intent => intent.actions)
    .filter((action): action is L9.ContractDeploy => action instanceof lib.ContractDeploy && String(action.address) === checkpoint.contractAddress);
  if (deploys.length !== 1) throw new Error("The transaction does not deploy the checkpoint's contract exactly once");
  const deployed = deploys[0]!.initialState;
  // The targets are the one constructor input the checkpoint does not name; the whole-state comparison below holds the
  // rest of the deploy state to what the constructor makes of them.
  const sealed = ledgerOf(build.contract, deployed);
  const expected = deployStateOf(LEDGERS[version], build, snapshotReplayCheckpoint({
    atoms: mandateAtomsCommitment(evidence.mandate), height: checkpoint.height, predecessor: checkpoint.predecessorRoot, start: checkpoint.start,
    targets: (sealed.targets as Uint8Array[]).slice(0, Number(sealed.targetCount)),
  }));
  if (!Buffer.from(deployed.serialize()).equals(Buffer.from(expected.serialize()))) {
    throw new Error("The contract's deploy state is not what the pinned replay constructor deploys for this checkpoint");
  }
  // The ledger names no transaction's network. Its well-formedness check, against an empty ledger of the checkpoint's
  // network with every other check off and before the earliest intent expires, refuses a transaction of another one.
  const unchecked = new lib.WellFormedStrictness();
  for (const check of ["enforceBalancing", "enforceLimits", "verifySignatures", "verifyNativeProofs", "verifyContractProofs"] as const) unchecked[check] = false;
  const expires = Math.min(...[...transaction.intents!.values()].map(intent => intent.ttl.getTime()));
  try {
    transaction.wellFormed(lib.LedgerState.blank(checkpoint.network), unchecked, new Date(expires - 1000));
  } catch (error) {
    if (error instanceof Error) throw new Error(`The deploy transaction is not for the checkpoint's network: ${error.message}`);
    throw error;
  }
  const current = ledgerByTag(evidence.contractState, "contract-state").lib.ContractState.deserialize(evidence.contractState);
  const { threshold, counter } = current.maintenanceAuthority;
  if (counter !== 0n || threshold < 1) throw new Error("The contract's maintenance authority has applied or can apply an update");
  const held = ledgerOf(build.contract, current);
  if (held.complete !== true || !conductCursorsEqual(replayCursor(held), checkpoint.end)) {
    throw new Error("The contract does not hold the checkpoint's completed replay at its end cursor");
  }
}

/**
 * Endorses a replay checkpoint. It copies every argument once and reads only the copies after. It signs only under the
 * current (last) epoch of its pinned trust schedule. Before it claims the position it refuses unless the checkpoint
 * follows its predecessor and the current epoch admits that predecessor (`requireConductContinuation`: the epoch's
 * anchored tip for the mandate, or a checkpoint carrying a quorum under the current policy; null for a mandate's first
 * checkpoint, unless the epoch anchors the mandate); the endorser's key is on the current roster; the mandate's pinned
 * operator signed the checkpoint's body; the mandate is the one the checkpoint names; `build`'s verifier keys are the endorser's pinned ones and the checkpoint's; the deploy
 * transaction is of the checkpoint's network and deploys its contract with exactly the initial state
 * `replayDeployState` makes from the named mandate's atoms, the checkpoint's height, predecessor root and start cursor;
 * and the contract's current state holds the completed replay at the checkpoint's end with its maintenance counter at 0
 * and threshold at least 1. That initial state can sign no maintenance update, so every later state of the contract is
 * a proven call of a pinned circuit. Then it records the checkpoint's body digest (`conductCheckpointBodyDigest`) at its
 * mandate and height, refusing any other body there (another root, or the same root under other labels or another
 * deployment), and signs the endorsement digest under the current policy: with a threshold above half the roster, two
 * bodies at one position reach a quorum only if at least 2 * threshold - roster size endorsers sign both. A key kept
 * across a rotation re-signs the identical body under the new policy; its old-policy signature never counts under it. A predecessor's quorum stands for its own continuity while fewer
 * than `threshold` endorsers of the current roster misbehave.
 */
export async function endorseReplayCheckpoint(
  endorser: ConductEndorser,
  checkpoint: ConductCheckpointV1,
  build: ReplayBuild,
  evidence: ReplayEndorsementEvidence,
): Promise<ConductCheckpointSignature> {
  const pins = snapshotEndorser(endorser);
  const body = snapshotConductCheckpoint(checkpoint);
  const replay = snapshotBuild(build);
  const read = snapshotEvidence(evidence, pins.schedule);
  const trust = requireConductContinuation(body, read.predecessor, pins.schedule);
  const digest = conductCheckpointDigest(body, trust);
  if (!trust.publicKeys.includes(pins.publicKey)) throw new Error("The endorser's key is not on the checkpoint roster");
  const operator = Object.hasOwn(pins.operators, body.mandateCommitment) ? pins.operators[body.mandateCommitment] : undefined;
  if (operator === undefined) throw new Error("No operator is pinned for the checkpoint's mandate");
  if (!conductOperatorSigned(body, operator, read.operatorSignature)) throw new Error("The checkpoint carries no valid signature of its mandate's operator");
  if (mandateCommitmentHex(read.mandate) !== body.mandateCommitment) throw new Error("The mandate given is not the one the checkpoint names");
  const keys = conductVerifierKeysDigest(replay.verifierKeys);
  if (keys !== pins.verifierKeysDigest || keys !== body.verifierKeysDigest) throw new Error("The replay build's verifier keys are not the pinned ones");
  requireDeployment(body, replay, read);
  // The claim is the operator-authorized body, which no trust policy changes: a key kept across a rotation re-signs the
  // identical body under the new policy, and refuses any other body at the position under any policy.
  const recorded = Buffer.from(conductCheckpointBodyDigest(body)).toString("hex");
  if (await pins.claim(`${body.mandateCommitment}:${body.height}`, recorded) !== recorded) {
    throw new Error(`This key already endorsed another checkpoint at height ${body.height} of mandate ${body.mandateCommitment}`);
  }
  const endorsement = { publicKey: pins.publicKey, signature: Buffer.from(await pins.sign(digest)).toString("hex") };
  if (!conductCheckpointSigners(body, trust, [endorsement]).has(pins.publicKey)) throw new Error("The signer returned no valid signature for the endorser's key");
  return endorsement;
}
