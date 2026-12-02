// The conduct replay contract's deploy state and the endorser-side signer of its checkpoints. A Midnight deploy runs no
// proof, so the deployer chooses the whole initial state; the signer accepts a deployment only when its initial state is,
// byte for byte, what the pinned constructor produces for the checkpoint, so every later state is a proven circuit call.
import * as runtime from "@midnight-ntwrk/compact-runtime";
import * as L8 from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import {
  conductCheckpointDigest, conductCheckpointFollows, conductCheckpointSigners, conductCursorsEqual, conductOperatorSigned, conductTrustDigest,
  conductVerifierKeysDigest, mandateAtomsCommitment, mandateCommitmentHex,
  type ConductCheckpointLink, type ConductCheckpointSignature, type ConductCheckpointTrust, type ConductCheckpointV1, type ConductReplayCursor,
  type ConductSigner, type MandateV1,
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

/** The replay constructor's arguments for `checkpoint`. */
export function replayArguments(checkpoint: ReplayCheckpoint): unknown[] {
  if (checkpoint.targets.length < 1 || checkpoint.targets.length > 3) throw new Error("a replay checkpoint pins one to three target roots");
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

/** The Midnight ledger a deployment is on. */
export type ReplayLedger = 8 | 9;

// Ledger 8 and Ledger 9 share the shape of every class used here; Ledger 8's are used through Ledger 9's types.
const LEDGERS: Readonly<Record<ReplayLedger, typeof L9>> = { 8: L8 as unknown as typeof L9, 9: L9 };

// The constructor reads no witness, but a contract instance requires a function for each.
const NO_WITNESSES = new Proxy({}, { get: () => () => { throw new Error("the replay constructor reads no witness"); } });

const ledgerOf = (contract: ReplayContract, state: L9.ContractState) => contract.ledger(runtime.StateValue.decode(state.data.state.encode() as never));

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
 * One roster key's signing side, with what it pins: the replay build's verifier keys digest, the roster and threshold
 * it endorses under (`conductTrustDigest`), and for each mandate commitment it serves the operator's Ed25519 public key.
 * Its claim records the whole endorsement digest at each position.
 */
export interface ConductEndorser extends ConductSigner {
  readonly verifierKeysDigest: string;
  readonly trustDigest: string;
  readonly operators: Readonly<Record<string, string>>;
}

/**
 * What an endorser read for a checkpoint, each from a finalized block of `ledger`: the transaction that deployed the
 * checkpoint's contract and the contract's state at its address now. With them, the mandate the checkpoint names, the
 * mandate operator's signature over the checkpoint's body (`authorizeConductCheckpoint`), and its predecessor with that
 * checkpoint's endorsements (null at height 0).
 */
export interface ReplayEndorsementEvidence {
  readonly mandate: MandateV1;
  readonly ledger: ReplayLedger;
  readonly deployTransaction: Uint8Array;
  readonly contractState: Uint8Array;
  readonly operatorSignature: string;
  readonly predecessor: ConductCheckpointLink | null;
}

// Refuses a deployment of `checkpoint` whose initial state is not, in the ledger's own serialization, the one the
// pinned constructor deploys for it, or whose current state is not that replay completed at the checkpoint's end with
// no maintenance update ever applied and none signable.
function requireDeployment(checkpoint: ConductCheckpointV1, build: ReplayBuild, evidence: ReplayEndorsementEvidence): void {
  const lib = LEDGERS[evidence.ledger];
  if (lib === undefined) throw new Error("The evidence names no Midnight ledger the replay runs on");
  const transaction = lib.Transaction.deserialize("signature", "proof", "binding", evidence.deployTransaction);
  const deploys = [...(transaction.intents?.values() ?? [])].flatMap(intent => intent.actions)
    .filter((action): action is L9.ContractDeploy => action instanceof lib.ContractDeploy && String(action.address) === checkpoint.contractAddress);
  if (deploys.length !== 1) throw new Error("The transaction does not deploy the checkpoint's contract exactly once");
  const deployed = deploys[0]!.initialState;
  // The targets are the one constructor input the checkpoint does not name; the whole-state comparison below holds the
  // rest of the deploy state to what the constructor makes of them.
  const sealed = ledgerOf(build.contract, deployed);
  const targets = (sealed.targets as Uint8Array[]).slice(0, Number(sealed.targetCount));
  const expected = replayDeployState(evidence.ledger, build, {
    atoms: mandateAtomsCommitment(evidence.mandate), height: checkpoint.height, predecessor: checkpoint.predecessorRoot, start: checkpoint.start, targets,
  });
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
  const current = lib.ContractState.deserialize(evidence.contractState);
  const { threshold, counter } = current.maintenanceAuthority;
  if (counter !== 0n || threshold < 1) throw new Error("The contract's maintenance authority has applied or can apply an update");
  const held = ledgerOf(build.contract, current);
  if (held.complete !== true || !conductCursorsEqual(replayCursor(held), checkpoint.end)) {
    throw new Error("The contract does not hold the checkpoint's completed replay at its end cursor");
  }
}

/**
 * Endorses a replay checkpoint. Before it claims the position it refuses unless `trust` is the endorser's pinned policy;
 * the mandate's pinned operator signed the checkpoint's body; the predecessor (null for a mandate's first checkpoint)
 * carries a quorum under `trust` and the checkpoint follows it; the mandate is the one the checkpoint names; `build`'s
 * verifier keys are the endorser's pinned ones and the checkpoint's; the deploy transaction is of the checkpoint's
 * network and deploys its contract with exactly the initial state `replayDeployState` makes from the named mandate's
 * atoms, the checkpoint's height, predecessor root and start cursor; and the contract's current state holds the
 * completed replay at the checkpoint's end with its maintenance counter at 0 and threshold at least 1. That initial
 * state can sign no maintenance update, so every later state of the contract is a proven call of a pinned circuit. Then
 * it records the endorsement digest at the checkpoint's mandate and height, refusing any other digest there (another
 * root, or the same root under other labels or another deployment), and signs: with a threshold above half the roster,
 * two digests at one position reach a quorum only if at least 2 * threshold - roster size endorsers sign both. A
 * predecessor's quorum stands for its own continuity while fewer than `threshold` endorsers misbehave.
 */
export async function endorseReplayCheckpoint(
  endorser: ConductEndorser,
  checkpoint: ConductCheckpointV1,
  trust: ConductCheckpointTrust,
  build: ReplayBuild,
  evidence: ReplayEndorsementEvidence,
): Promise<ConductCheckpointSignature> {
  const digest = conductCheckpointDigest(checkpoint, trust);
  if (conductTrustDigest(trust) !== endorser.trustDigest) throw new Error("The trust policy is not the endorser's pinned one");
  if (!trust.publicKeys.includes(endorser.publicKey)) throw new Error("The endorser's key is not on the checkpoint roster");
  const operator = Object.hasOwn(endorser.operators, checkpoint.mandateCommitment) ? endorser.operators[checkpoint.mandateCommitment] : undefined;
  if (operator === undefined) throw new Error("No operator is pinned for the checkpoint's mandate");
  if (!conductOperatorSigned(checkpoint, operator, evidence.operatorSignature)) throw new Error("The checkpoint carries no valid signature of its mandate's operator");
  const { predecessor, mandate } = evidence;
  if (!conductCheckpointFollows(checkpoint, predecessor?.checkpoint ?? null)) throw new Error("The checkpoint does not follow its predecessor");
  if (predecessor !== null && conductCheckpointSigners(predecessor.checkpoint, trust, predecessor.endorsements).size < trust.threshold) {
    throw new Error("The predecessor carries no quorum under the checkpoint's trust policy");
  }
  if (mandateCommitmentHex(mandate) !== checkpoint.mandateCommitment) throw new Error("The mandate given is not the one the checkpoint names");
  const keys = conductVerifierKeysDigest(build.verifierKeys);
  if (keys !== endorser.verifierKeysDigest || keys !== checkpoint.verifierKeysDigest) throw new Error("The replay build's verifier keys are not the pinned ones");
  requireDeployment(checkpoint, build, evidence);
  const recorded = Buffer.from(digest).toString("hex");
  if (await endorser.claim(`${checkpoint.mandateCommitment}:${checkpoint.height}`, recorded) !== recorded) {
    throw new Error(`This key already endorsed another checkpoint at height ${checkpoint.height} of mandate ${checkpoint.mandateCommitment}`);
  }
  const endorsement = { publicKey: endorser.publicKey, signature: Buffer.from(await endorser.sign(digest)).toString("hex") };
  if (!conductCheckpointSigners(checkpoint, trust, [endorsement]).has(endorser.publicKey)) throw new Error("The signer returned no valid signature for the endorser's key");
  return endorsement;
}
