// The conduct replay contract's deploy state and the endorser-side signer of its checkpoints. A Midnight deploy runs no
// proof, so the deployer chooses the whole initial state; the signer accepts a deployment only when its initial state is,
// byte for byte, what the pinned constructor produces for the checkpoint, so every later state is a proven circuit call.
// Every caller input is copied once at the entry and only the copy is read after.
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L8 from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import { taggedLedger } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import {
  CONDUCT_CHAIN_GENESIS_ROOT, CONDUCT_GENESIS_CURSOR, CONDUCT_REPLAY_V2, conductCheckpointBodyDigest, conductCheckpointDigest, conductCheckpointSigners,
  conductCursorsEqual, conductCheckpointFollows, conductOperatorSigned, conductVerifierKeysDigest, decodeMandate, encodeMandate, mandateAtomsCommitment,
  mandateAtomsCommitmentV2, mandateCommitmentHex, mandateCommitmentV2Hex, snapshotBytes, snapshotConductCheckpoint, snapshotConductCursor,
  snapshotConductCursorV2, snapshotConductLink, snapshotConductSigner, snapshotConductTrustSchedule, snapshotList, snapshotRecord,
  type ConductCheckpoint, type ConductCheckpointLink, type ConductCheckpointSignature, type ConductReplayCursor, type ConductReplayCursorV2, type ConductSigner,
  type ConductTrustSchedule, type MandateV1, type MandateV2,
} from "@fluxpointstudios/orynq-sdk-conduct";
import {
  constructorArgumentsV2, replayArgumentsV2, replayCursorV2, snapshotReplayCheckpointV2, type ReplayCheckpointV2,
} from "./conduct/replay-v2.js";

export {
  checkKeyedBuild, keyedBuild, loadKeyedReplay, replayCall, replayCircuitCall, replayDeploy, replayLedger, type KeyedReplay, type KeyedReplayContract,
  type ReplayUnit,
} from "./conduct/keyed-replay.js";
export {
  genesisCheckpointV2, genesisCursorV2, mandateOpeningV2Of, newReplaySalt, replayCursorV2, replayLinksV2, replayStepV2, stepOutcomeV2, zeroStateV2,
  type ReplayCallV2, type ReplayCheckpointV2, type ReplayLinkV2, type ReplayModuleV2, type ReplayOutcomeV2, type TracedActionV2,
} from "./conduct/replay-v2.js";
export {
  stepOpeningOf, stepOpeningV2Of, stepWitnessFunctions, type MandateAtoms, type PathStep, type StepContext, type StepContextV2,
  type StepOpening, type StepOpeningV2, type StepStateV2, type StepWitness, type StepWorld, type StepWorldV2, type TracedAction, type WindowSplit, type WitnessRecord,
} from "./conduct/step-opening.js";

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

/** The first checkpoint of a mandate's chain, at the genesis cursor, pinning `targets`. */
export const genesisCheckpoint = (atoms: Uint8Array, targets: readonly Uint8Array[]): ReplayCheckpoint =>
  ({ atoms, height: 0n, predecessor: CONDUCT_CHAIN_GENESIS_ROOT, start: CONDUCT_GENESIS_CURSOR, targets });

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

function deployStateOf(lib: typeof L9, build: ReplayBuild, args: readonly unknown[]): L9.ContractState {
  const constructed = new build.contract.Contract(NO_WITNESSES).initialState(runtime.createConstructorContext(undefined, "00".repeat(32)), ...args);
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
  return deployStateOf(lib, snapshotBuild(build), replayArguments(snapshotReplayCheckpoint(checkpoint)));
}

/**
 * The contract state the pinned v2 replay constructor deploys for `checkpoint` on `ledger`, as `replayDeployState` does
 * for v1: the constructor's ledger, `build`'s circuits under their verifier keys and nothing else, and a maintenance
 * authority that can sign nothing.
 */
export function replayDeployStateV2(ledger: 8, build: ReplayBuild, checkpoint: ReplayCheckpointV2): L8.ContractState;
export function replayDeployStateV2(ledger: 9, build: ReplayBuild, checkpoint: ReplayCheckpointV2): L9.ContractState;
export function replayDeployStateV2(ledger: ReplayLedger, build: ReplayBuild, checkpoint: ReplayCheckpointV2): L8.ContractState | L9.ContractState;
export function replayDeployStateV2(ledger: ReplayLedger, build: ReplayBuild, checkpoint: ReplayCheckpointV2): L8.ContractState | L9.ContractState {
  const lib = LEDGERS[ledger];
  if (lib === undefined) throw new TypeError("Invalid replay ledger");
  return deployStateOf(lib, snapshotBuild(build), replayArgumentsV2(snapshotReplayCheckpointV2(checkpoint)));
}

/**
 * One roster key's signing side, with what it pins: the replay build's verifier keys digest and the trust schedule
 * whose current (last) epoch it endorses under, the mandates that epoch serves and their operators' keys (every
 * endorser and verifier pins the identical schedule). Its claim records the checkpoint's body digest at each position.
 */
export interface ConductEndorser extends ConductSigner {
  /** The pinned v1 replay build's verifier keys digest. */
  readonly verifierKeysDigest: string;
  /** The pinned v2 replay build's verifier keys digest; an endorser without one endorses no v2 checkpoint. */
  readonly verifierKeysDigestV2?: string;
  readonly trustSchedule: ConductTrustSchedule;
}

function snapshotEndorser(source: ConductEndorser) {
  const signer = snapshotConductSigner(source);
  const { verifierKeysDigest, verifierKeysDigestV2, trustSchedule } = source;
  if (typeof verifierKeysDigest !== "string" || (verifierKeysDigestV2 !== undefined && typeof verifierKeysDigestV2 !== "string")) throw new TypeError("Invalid endorser");
  return Object.freeze({ ...signer, verifierKeysDigest, verifierKeysDigestV2, schedule: snapshotConductTrustSchedule(trustSchedule) });
}
type EndorserPins = ReturnType<typeof snapshotEndorser>;

/**
 * What an endorser read for a checkpoint, each from a finalized block: the transaction that deployed the checkpoint's
 * contract and the contract's state at its address now, each read with the ledger its own header names. With them, the
 * mandate the checkpoint names, the mandate operator's signature over the checkpoint's body (`authorizeConductCheckpoint`),
 * and its predecessor with that checkpoint's endorsements (null at height 0).
 */
export interface ReplayEndorsementEvidence {
  /** The checkpoint's mandate: a v1 mandate for a v1 checkpoint, the v2 mandate whose C2 it names for a v2 one. */
  readonly mandate: MandateV1 | MandateV2;
  readonly deployTransaction: Uint8Array;
  readonly contractState: Uint8Array;
  readonly operatorSignature: string;
  readonly predecessor: ConductCheckpointLink | null;
}

function snapshotEvidence(source: ReplayEndorsementEvidence, schedule: ConductTrustSchedule, generation: ReplayGeneration): ReplayEndorsementEvidence {
  const fields = snapshotRecord(source, ["mandate", "deployTransaction", "contractState", "operatorSignature", "predecessor"], "Invalid endorsement evidence");
  if (typeof fields.operatorSignature !== "string") throw new TypeError("Invalid operator signature");
  return Object.freeze({
    mandate: generation.mandate(fields.mandate),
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
function requireDeployment(generation: ReplayGeneration, checkpoint: ConductCheckpoint, build: ReplayBuild, evidence: ReplayEndorsementEvidence): void {
  const { lib, version } = ledgerByTag(evidence.deployTransaction, "transaction");
  const transaction = lib.Transaction.deserialize("signature", "proof", "binding", evidence.deployTransaction);
  const deploys = [...(transaction.intents?.values() ?? [])].flatMap(intent => intent.actions)
    .filter((action): action is L9.ContractDeploy => action instanceof lib.ContractDeploy && String(action.address) === checkpoint.contractAddress);
  if (deploys.length !== 1) throw new Error("The transaction does not deploy the checkpoint's contract exactly once");
  const deployed = deploys[0]!.initialState;
  // The targets are the one constructor input the checkpoint does not name; the whole-state comparison below holds the
  // rest of the deploy state to what the constructor makes of them.
  const expected = deployStateOf(LEDGERS[version], build, generation.deployArguments(checkpoint, evidence.mandate, ledgerOf(build.contract, deployed)));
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
  if (!generation.completed(ledgerOf(build.contract, current), checkpoint, evidence.mandate)) {
    throw new Error("The contract does not hold the checkpoint's completed replay at its end cursor");
  }
}

/**
 * A replay generation as an endorser checks it: the verifier keys digest it pins for that generation's build, the
 * mandate the checkpoint names and its identity (C for v1, C2 for v2), the constructor arguments of the deploy state
 * (the targets read from the sealed state, the one input a checkpoint does not name), and the completed end state.
 */
interface ReplayGeneration {
  readonly pinned: (pins: EndorserPins) => string | undefined;
  readonly mandate: (source: unknown) => MandateV1 | MandateV2;
  readonly identity: (mandate: MandateV1 | MandateV2) => string;
  readonly deployArguments: (checkpoint: ConductCheckpoint, mandate: MandateV1 | MandateV2, sealed: Record<string, unknown>) => unknown[];
  readonly completed: (held: Record<string, unknown>, checkpoint: ConductCheckpoint, mandate: MandateV1 | MandateV2) => boolean;
}

const REPLAY_V1: ReplayGeneration = {
  pinned: pins => pins.verifierKeysDigest,
  // One encoding of the caller's mandate, read once, decoded back to a plain mandate.
  mandate: source => decodeMandate(encodeMandate(source as MandateV1)),
  identity: mandate => mandateCommitmentHex(mandate),
  deployArguments: (checkpoint, mandate, sealed) => replayArguments(snapshotReplayCheckpoint({
    atoms: mandateAtomsCommitment(mandate), height: checkpoint.height, predecessor: checkpoint.predecessorRoot, start: checkpoint.start as ConductReplayCursor,
    targets: (sealed.targets as Uint8Array[]).slice(0, Number(sealed.targetCount)),
  })),
  completed: (held, checkpoint) => held.complete === true && conductCursorsEqual(replayCursor(held), checkpoint.end),
};

const REPLAY_V2: ReplayGeneration = {
  pinned: pins => pins.verifierKeysDigestV2,
  // One encoding of the caller's v1 fields and one copy of each v2 root; mandateCommitmentV2 validates the copy.
  mandate: source => {
    const { counterpartyAllowlistRootV2, egressAllowlistRootV2, ...fields } = source as MandateV2;
    const mandate: MandateV2 = {
      ...decodeMandate(encodeMandate(fields)), counterpartyAllowlistRootV2: snapshotBytes(counterpartyAllowlistRootV2, "Invalid v2 root"),
      egressAllowlistRootV2: snapshotBytes(egressAllowlistRootV2, "Invalid v2 root"),
    };
    mandateCommitmentV2Hex(mandate);
    return Object.freeze(mandate);
  },
  identity: mandate => mandateCommitmentV2Hex(mandate as MandateV2),
  // The head of the target chain is sealed; the identity is the mandate's C2, never C.
  deployArguments: (checkpoint, mandate, sealed) => constructorArgumentsV2(Buffer.from(mandateCommitmentV2Hex(mandate as MandateV2), "hex"), checkpoint.height,
    checkpoint.predecessorRoot, snapshotConductCursorV2(checkpoint.start as ConductReplayCursorV2), sealed.targets as Uint8Array),
  // The replay holds the named mandate's K2, which only its opening writes, so its steps ran under the mandate's own atoms.
  completed: (held, checkpoint, mandate) => held.complete === true &&
    Buffer.from(held.atoms as Uint8Array).equals(mandateAtomsCommitmentV2(mandate as MandateV2)) && conductCursorsEqual(replayCursorV2(held), checkpoint.end),
};

const generationOf = (checkpoint: ConductCheckpoint): ReplayGeneration => ("generation" in checkpoint && checkpoint.generation === CONDUCT_REPLAY_V2 ? REPLAY_V2 : REPLAY_V1);

/**
 * Endorses a replay checkpoint. It copies every argument once and reads only the copies after. It signs only for a
 * mandate the current (last) epoch of its pinned trust schedule serves, under that epoch's policy and on the network
 * that epoch pins: a mandate of an ended epoch is refused at every height, genesis included. Before it claims the
 * position it refuses unless the endorser's key is on the current roster; that epoch's operator for the mandate signed the checkpoint's body; the
 * checkpoint follows its predecessor (null for the mandate's first checkpoint), which carries a quorum under the current
 * policy; the mandate is the one the checkpoint names; `build`'s verifier keys are the endorser's pinned ones and the checkpoint's; the deploy
 * transaction is of the checkpoint's network and deploys its contract with exactly the initial state
 * `replayDeployState` makes from the named mandate's atoms, the checkpoint's height, predecessor root and start cursor;
 * and the contract's current state holds the completed replay at the checkpoint's end with its maintenance counter at 0
 * and threshold at least 1. That initial state can sign no maintenance update, so every later state of the contract is
 * a proven call of a pinned circuit. Then it records the checkpoint's body digest (`conductCheckpointBodyDigest`) at its
 * mandate and height, refusing any other body there (another root, or the same root under other labels or another
 * deployment), and signs the endorsement digest under the current policy: with a threshold above half the roster, two
 * bodies at one position reach a quorum only if at least 2 * threshold - roster size endorsers sign both. A
 * predecessor's quorum stands for its own continuity while fewer than `threshold` endorsers misbehave.
 */
export async function endorseReplayCheckpoint(
  endorser: ConductEndorser,
  checkpoint: ConductCheckpoint,
  build: ReplayBuild,
  evidence: ReplayEndorsementEvidence,
): Promise<ConductCheckpointSignature> {
  const pins = snapshotEndorser(endorser);
  const body = snapshotConductCheckpoint(checkpoint);
  const generation = generationOf(body);
  const replay = snapshotBuild(build);
  const read = snapshotEvidence(evidence, pins.schedule, generation);
  const current = pins.schedule.at(-1)!;
  if (!Object.hasOwn(current.mandates, body.mandateCommitment)) {
    throw new Error(pins.schedule.some(epoch => Object.hasOwn(epoch.mandates, body.mandateCommitment))
      ? "The checkpoint's mandate belongs to an ended trust epoch"
      : "The current trust epoch does not serve the checkpoint's mandate");
  }
  if (body.network !== current.network) throw new Error("The checkpoint names another network than the one its trust epoch pins");
  const { trust } = current;
  const digest = conductCheckpointDigest(body, trust);
  if (!trust.publicKeys.includes(pins.publicKey)) throw new Error("The endorser's key is not on the checkpoint roster");
  if (!conductOperatorSigned(body, current.mandates[body.mandateCommitment]!, read.operatorSignature)) {
    throw new Error("The checkpoint carries no valid signature of its mandate's operator");
  }
  const { predecessor } = read;
  if (!conductCheckpointFollows(body, predecessor?.checkpoint ?? null)) throw new Error("The checkpoint does not follow its predecessor");
  if (predecessor !== null && conductCheckpointSigners(predecessor.checkpoint, trust, predecessor.endorsements).size < trust.threshold) {
    throw new Error("The predecessor carries no quorum under the current trust epoch");
  }
  if (generation.identity(read.mandate) !== body.mandateCommitment) throw new Error("The mandate given is not the one the checkpoint names");
  const pinned = generation.pinned(pins);
  if (pinned === undefined) throw new Error("The endorser pins no replay build of the checkpoint's generation");
  const keys = conductVerifierKeysDigest(replay.verifierKeys);
  if (keys !== pinned || keys !== body.verifierKeysDigest) throw new Error("The replay build's verifier keys are not the pinned ones");
  requireDeployment(generation, body, replay, read);
  // The claim is the operator-authorized body, so the key signs one body per position, the identical one again on retry.
  const recorded = Buffer.from(conductCheckpointBodyDigest(body)).toString("hex");
  if (await pins.claim(`${body.mandateCommitment}:${body.height}`, recorded) !== recorded) {
    throw new Error(`This key already endorsed another checkpoint at height ${body.height} of mandate ${body.mandateCommitment}`);
  }
  const endorsement = { publicKey: pins.publicKey, signature: Buffer.from(await pins.sign(digest)).toString("hex") };
  if (!conductCheckpointSigners(body, trust, [endorsement]).has(pins.publicKey)) throw new Error("The signer returned no valid signature for the endorser's key");
  return endorsement;
}
