import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hexToBytes } from "./bytes.js";
import { cborEncode, type CborValue } from "./cbor.js";
import { snapshotBytes, snapshotList, snapshotRecord } from "./snapshot.js";

/**
 * Where a replay stands between two guard events, as the conduct replay contract's ledger holds it: the trace's rolling
 * root (`latestRoot`), the next guard log sequence (`nextSequence`), the least trace sequence the next event may carry
 * (`nextTraceSequence`), the spend window and the spend approved in it, and the last action and guard clocks.
 */
export interface ConductReplayCursor {
  readonly traceRoot: string;
  readonly nextGuardSequence: bigint;
  readonly nextTraceSequence: bigint;
  readonly windowIndex: bigint;
  readonly spent: bigint;
  readonly lastTimestamp: bigint;
  readonly lastGuardClock: bigint;
}

/**
 * One checkpoint of a mandate's chain: the deployment that replayed it, its height in the chain, the root of the
 * checkpoint before it and the cursor it starts and ends at.
 */
export interface ConductCheckpointV1 {
  readonly network: string;
  readonly contractAddress: string;
  readonly provider: string;
  readonly guardRunId: string;
  readonly mandateCommitment: string;
  readonly height: bigint;
  readonly predecessorRoot: string;
  readonly start: ConductReplayCursor;
  readonly end: ConductReplayCursor;
  readonly verifierKeysDigest: string;
  readonly measurementDigest: string;
}

export interface ConductCheckpointTrust {
  readonly publicKeys: readonly string[];
  readonly threshold: number;
}

export interface ConductCheckpointSignature {
  readonly publicKey: string;
  readonly signature: string;
}

export interface ConductCheckpointLink {
  readonly checkpoint: ConductCheckpointV1;
  readonly endorsements: readonly ConductCheckpointSignature[];
}

/** Where an ended mandate's chain stopped: its last height and the `conductChainDigest` of its checkpoints. */
export interface ConductEndedMandate {
  readonly height: bigint;
  readonly chainDigest: string;
}

/**
 * One roster's era: the Midnight network every checkpoint of its mandates names, its quorum policy and the mandates it
 * serves, each mandate commitment mapped to its operator's Ed25519 public key. A mandate is served by exactly one epoch
 * and never outlives it: a rotation ends every mandate of the outgoing epoch, and pins in `ended` where each one stopped
 * (null for one that never started). The current epoch has ended nothing.
 */
export interface ConductTrustEpoch {
  readonly network: string;
  readonly trust: ConductCheckpointTrust;
  readonly mandates: Readonly<Record<string, string>>;
  readonly ended: Readonly<Record<string, ConductEndedMandate | null>>;
}

/**
 * Trust epochs in rotation order, the last one current. No quorum policy, and no mandate, appears in two epochs, and
 * every epoch before the current one pins the tip of each mandate it served.
 */
export type ConductTrustSchedule = readonly ConductTrustEpoch[];

export const CONDUCT_CHAIN_GENESIS_ROOT = "00".repeat(32);

/** The cursor a mandate's first checkpoint starts at: the process-trace genesis root, guard sequence 0 and no spend. */
export const CONDUCT_GENESIS_CURSOR: ConductReplayCursor = Object.freeze({
  traceRoot: "0a39030ff99fb578718bf7a15460aa1f2c1300c612e4813246a33970854712a4",
  nextGuardSequence: 0n, nextTraceSequence: 0n, windowIndex: 0n, spent: 0n, lastTimestamp: 0n, lastGuardClock: 0n,
});

const DOMAIN = "orynq:conduct:checkpoint:v1";
const KEYS_DOMAIN = "orynq:conduct:verifier-keys:v1";
const TRUST_DOMAIN = "orynq:conduct:trust:v1";
const BODY_DOMAIN = "orynq:conduct:checkpoint-body:v1";
const ROOT_DOMAIN = "orynq:conduct:checkpoint-root:v1";
const CHAIN_DOMAIN = "orynq:conduct:chain:v1";
const U64_MAX = (1n << 64n) - 1n;
// The longest endorsement list verification reads, as entries per roster key.
const MAX_ENTRIES_PER_KEY = 2;
const COUNTERS = ["nextGuardSequence", "nextTraceSequence", "windowIndex", "spent", "lastTimestamp", "lastGuardClock"] as const;
const CURSOR_KEYS = ["traceRoot", ...COUNTERS];
const CHECKPOINT_KEYS = ["network", "contractAddress", "provider", "guardRunId", "mandateCommitment", "height", "predecessorRoot", "start", "end",
  "verifierKeysDigest", "measurementDigest"];

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,256}$/.test(value)) throw new TypeError("Invalid checkpoint identifier");
  return value;
}

function hex(value: unknown, bytes: number): Uint8Array {
  if (typeof value !== "string" || value.length !== bytes * 2 || /[^0-9a-f]/.test(value)) {
    throw new TypeError("Invalid checkpoint hex");
  }
  return hexToBytes(value);
}

function u64(value: unknown, name: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw new TypeError(`Invalid checkpoint ${name}`);
  return value;
}

// Refuses with a TypeError bytes that are not the RFC 8032 encoding of a point of the prime-order subgroup: no point, a
// non-canonical spelling, the identity or another small-order point, or a point with a torsion component.
function requirePrimeOrderPoint(bytes: Uint8Array): void {
  let point: InstanceType<typeof ed25519.Point>;
  try {
    point = ed25519.Point.fromHex(bytes, false);
  } catch (error) {
    if (error instanceof Error) throw new TypeError("Invalid checkpoint signing point", { cause: error });
    throw error;
  }
  if (point.isSmallOrder() || !point.isTorsionFree()) throw new TypeError("Invalid checkpoint signing point");
}

/** A frozen plain copy of a replay cursor, each field read once and checked. */
export function snapshotConductCursor(source: ConductReplayCursor): ConductReplayCursor {
  const cursor = snapshotRecord(source, CURSOR_KEYS, "Invalid checkpoint cursor");
  hex(cursor.traceRoot, 32);
  for (const name of COUNTERS) u64(cursor[name], name);
  return cursor as unknown as ConductReplayCursor;
}

/** A frozen plain copy of a checkpoint and its cursors, each field read once and checked; every entry point starts here. */
export function snapshotConductCheckpoint(source: ConductCheckpointV1): ConductCheckpointV1 {
  const fields = snapshotRecord(source, CHECKPOINT_KEYS, "Invalid checkpoint");
  for (const name of ["network", "contractAddress", "provider", "guardRunId"] as const) identifier(fields[name]);
  for (const name of ["mandateCommitment", "predecessorRoot", "verifierKeysDigest", "measurementDigest"] as const) hex(fields[name], 32);
  u64(fields.height, "height");
  return Object.freeze({ ...fields, start: snapshotConductCursor(fields.start as ConductReplayCursor), end: snapshotConductCursor(fields.end as ConductReplayCursor) }) as unknown as ConductCheckpointV1;
}

/** A frozen plain copy of a trust policy whose threshold exceeds half its roster of distinct prime-order keys. */
export function snapshotConductTrust(source: ConductCheckpointTrust): ConductCheckpointTrust {
  const fields = snapshotRecord(source, ["publicKeys", "threshold"], "Invalid checkpoint roster or threshold");
  const publicKeys = snapshotList(fields.publicKeys, "Invalid checkpoint roster");
  const { threshold } = fields;
  if (typeof threshold !== "number" || !Number.isSafeInteger(threshold) || 2 * threshold <= publicKeys.length || threshold > publicKeys.length ||
      new Set(publicKeys).size !== publicKeys.length) {
    throw new TypeError("Invalid checkpoint roster or threshold");
  }
  for (const key of publicKeys) requirePrimeOrderPoint(hex(key, 32));
  return Object.freeze({ publicKeys: publicKeys as readonly string[], threshold });
}

// A frozen copy of a record keyed by mandate commitment, each value read once and checked by `value`.
function snapshotByMandate<T>(source: unknown, refusal: string, value: (entry: unknown) => T): Readonly<Record<string, T>> {
  if (typeof source !== "object" || source === null || Array.isArray(source)) throw new TypeError(refusal);
  const copy: Readonly<Record<string, unknown>> = { ...source };
  if (Reflect.ownKeys(copy).some(key => typeof key !== "string")) throw new TypeError(refusal);
  return Object.freeze(Object.fromEntries(Object.entries(copy).map(([mandate, entry]) => {
    hex(mandate, 32);
    return [mandate, value(entry)];
  })));
}

// Operator keys are checked for form only here; the one key a call uses is checked as a curve point where it is used.
const operatorKey = (entry: unknown): string => {
  hex(entry, 32);
  return entry as string;
};

function endedTip(entry: unknown): ConductEndedMandate | null {
  if (entry === null) return null;
  const tip = snapshotRecord(entry, ["height", "chainDigest"], "Invalid ended mandate");
  hex(tip.chainDigest, 32);
  return Object.freeze({ height: u64(tip.height, "ended height"), chainDigest: tip.chainDigest as string });
}

/**
 * A frozen plain copy of a trust schedule: at least one epoch, each with its network, a valid policy and its mandates'
 * operator keys (checked for form; a call checks the one key it uses as a curve point), no policy and no mandate in two
 * epochs; every epoch before the last pins a tip for exactly the mandates it serves, and the last pins none.
 */
export function snapshotConductTrustSchedule(source: ConductTrustSchedule): ConductTrustSchedule {
  const epochs = snapshotList(source, "Invalid trust schedule").map(entry => {
    const epoch = snapshotRecord(entry, ["network", "trust", "mandates", "ended"], "Invalid trust epoch");
    return Object.freeze({
      network: identifier(epoch.network),
      trust: snapshotConductTrust(epoch.trust as ConductCheckpointTrust),
      mandates: snapshotByMandate(epoch.mandates, "Invalid epoch mandates", operatorKey),
      ended: snapshotByMandate(epoch.ended, "Invalid ended mandates", endedTip),
    });
  });
  if (epochs.length === 0) throw new TypeError("A trust schedule has at least one epoch");
  for (const [index, epoch] of epochs.entries()) {
    const served = Object.keys(epoch.mandates);
    const ended = Object.keys(epoch.ended);
    const complete = index < epochs.length - 1 ? ended.length === served.length && served.every(mandate => Object.hasOwn(epoch.ended, mandate)) : ended.length === 0;
    if (!complete) throw new TypeError("An ended trust epoch pins a tip for exactly the mandates it served, and the current one for none");
  }
  if (new Set(epochs.map(epoch => trustDigestOf(epoch.trust))).size !== epochs.length) throw new TypeError("A quorum policy appears in two trust epochs");
  const mandates = epochs.flatMap(epoch => Object.keys(epoch.mandates));
  if (new Set(mandates).size !== mandates.length) throw new TypeError("A mandate appears in two trust epochs");
  return Object.freeze(epochs);
}

// Endorsement entries, each key and signature read once; an entry that is not an object of two strings counts for nothing.
function snapshotEndorsements(source: unknown, max: number): readonly ConductCheckpointSignature[] {
  return snapshotList(source, "Invalid endorsements", max).flatMap(entry => {
    if (typeof entry !== "object" || entry === null) return [];
    const { publicKey, signature } = entry as { readonly publicKey: unknown; readonly signature: unknown };
    return typeof publicKey === "string" && typeof signature === "string" ? [Object.freeze({ publicKey, signature })] : [];
  });
}

// At most this many endorsement entries are read for a link under `schedule`: twice its largest roster.
const entryBound = (schedule: ConductTrustSchedule): number => MAX_ENTRIES_PER_KEY * Math.max(...schedule.map(epoch => epoch.trust.publicKeys.length));

function linkOf(source: unknown, bound: number): ConductCheckpointLink {
  const fields = snapshotRecord(source, ["checkpoint", "endorsements"], "Invalid checkpoint link");
  return Object.freeze({ checkpoint: snapshotConductCheckpoint(fields.checkpoint as ConductCheckpointV1), endorsements: snapshotEndorsements(fields.endorsements, bound) });
}

/**
 * A frozen plain copy of a chain link: its checkpoint and its endorsement entries, each read once, at most twice as many
 * entries as `schedule`'s largest roster has keys.
 */
export function snapshotConductLink(source: ConductCheckpointLink, schedule: ConductTrustSchedule): ConductCheckpointLink {
  return linkOf(source, entryBound(snapshotConductTrustSchedule(schedule)));
}

const cursorBody = (cursor: ConductReplayCursor): [Uint8Array, ...bigint[]] => [hexToBytes(cursor.traceRoot), ...COUNTERS.map(name => cursor[name])];
const cursorsEqual = (a: ConductReplayCursor, b: ConductReplayCursor): boolean => a.traceRoot === b.traceRoot && COUNTERS.every(name => a[name] === b[name]);

function rootOf(checkpoint: ConductCheckpointV1): string {
  const { mandateCommitment, height, predecessorRoot, start, end } = checkpoint;
  if ((height === 0n) !== (predecessorRoot === CONDUCT_CHAIN_GENESIS_ROOT) || (height === 0n && !cursorsEqual(start, CONDUCT_GENESIS_CURSOR))) {
    throw new TypeError("A checkpoint starts at the chain genesis at height 0 and only there");
  }
  const body = [ROOT_DOMAIN, hexToBytes(mandateCommitment), height, hexToBytes(predecessorRoot), cursorBody(start), cursorBody(end)];
  return createHash("sha256").update(cborEncode(body)).digest("hex");
}

// The checkpoint's context, mandate, height, predecessor root and root, in the order both of its digests carry them.
function bodyFields(checkpoint: ConductCheckpointV1): CborValue[] {
  const { network, contractAddress, provider, guardRunId, mandateCommitment, height, predecessorRoot, verifierKeysDigest, measurementDigest } = checkpoint;
  return [network, contractAddress, provider, guardRunId, hexToBytes(mandateCommitment), height, hexToBytes(predecessorRoot), hexToBytes(rootOf(checkpoint)),
    hexToBytes(verifierKeysDigest), hexToBytes(measurementDigest)];
}

const trustBody = (trust: ConductCheckpointTrust): [bigint, Uint8Array[]] => [BigInt(trust.threshold), [...trust.publicKeys].sort().map(key => hexToBytes(key))];
const digestOf = (checkpoint: ConductCheckpointV1, trust: ConductCheckpointTrust): Uint8Array =>
  new Uint8Array(createHash("sha256").update(cborEncode([DOMAIN, ...bodyFields(checkpoint), ...trustBody(trust)])).digest());
const bodyDigestOf = (checkpoint: ConductCheckpointV1): Uint8Array =>
  new Uint8Array(createHash("sha256").update(cborEncode([BODY_DOMAIN, ...bodyFields(checkpoint)])).digest());

function followsOf(checkpoint: ConductCheckpointV1, predecessor: ConductCheckpointV1 | null): boolean {
  if (predecessor === null) return checkpoint.height === 0n;
  return checkpoint.network === predecessor.network && checkpoint.mandateCommitment === predecessor.mandateCommitment && checkpoint.height === predecessor.height + 1n &&
    checkpoint.predecessorRoot === rootOf(predecessor) && cursorsEqual(checkpoint.start, predecessor.end);
}

// Whether `signature` is a strict Ed25519 signature over `digest` by a key of `roster`, named exactly as the roster names it.
function signsDigest(digest: Uint8Array, roster: ReadonlySet<string>, publicKey: string, signature: string): boolean {
  if (!roster.has(publicKey) || !/^[0-9a-f]{128}$/.test(signature)) return false;
  const bytes = hexToBytes(signature);
  try {
    requirePrimeOrderPoint(bytes.subarray(0, 32));
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
  return ed25519.verify(bytes, digest, hexToBytes(publicKey), { zip215: false });
}

function signersOf(checkpoint: ConductCheckpointV1, trust: ConductCheckpointTrust, endorsements: readonly ConductCheckpointSignature[]): ReadonlySet<string> {
  const digest = digestOf(checkpoint, trust);
  const roster = new Set(trust.publicKeys);
  const signers = new Set<string>();
  for (const { publicKey, signature } of endorsements) {
    if (signers.size >= trust.threshold) break;
    if (!signers.has(publicKey) && signsDigest(digest, roster, publicKey, signature)) signers.add(publicKey);
  }
  return signers;
}

const hasQuorum = (link: ConductCheckpointLink, trust: ConductCheckpointTrust): boolean =>
  signersOf(link.checkpoint, trust, link.endorsements).size >= trust.threshold;

const trustDigestOf = (trust: ConductCheckpointTrust): string => createHash("sha256").update(cborEncode([TRUST_DOMAIN, ...trustBody(trust)])).digest("hex");

/**
 * The checkpoint's root: the SHA-256 of a domain-tagged canonical CBOR array of its mandate, height, predecessor root
 * and start and end cursors. Through the predecessor root it commits to the whole chain below it. A checkpoint at height
 * 0, and only there, has the genesis predecessor root and starts at `CONDUCT_GENESIS_CURSOR`.
 */
export function conductCheckpointRoot(checkpoint: ConductCheckpointV1): string {
  return rootOf(snapshotConductCheckpoint(checkpoint));
}

/**
 * The SHA-256 digest of a domain-tagged canonical CBOR array of the checkpoint's context, its mandate, height,
 * predecessor root and root, and the pinned quorum policy. The threshold must exceed half the roster.
 */
export function conductCheckpointDigest(checkpoint: ConductCheckpointV1, trust: ConductCheckpointTrust): Uint8Array {
  return digestOf(snapshotConductCheckpoint(checkpoint), snapshotConductTrust(trust));
}

/** The hex SHA-256 of the canonical CBOR array of `orynq:conduct:trust:v1`, the threshold and the sorted raw roster. */
export function conductTrustDigest(trust: ConductCheckpointTrust): string {
  return trustDigestOf(snapshotConductTrust(trust));
}

/**
 * What a mandate's operator signs to authorize a checkpoint: the SHA-256 of the canonical CBOR array of
 * `orynq:conduct:checkpoint-body:v1` and every checkpoint field but the endorsements (its context, mandate, height,
 * predecessor root, and through its root both cursors).
 */
export function conductCheckpointBodyDigest(checkpoint: ConductCheckpointV1): Uint8Array {
  return bodyDigestOf(snapshotConductCheckpoint(checkpoint));
}

const chainDigestOf = (checkpoints: readonly ConductCheckpointV1[]): string =>
  createHash("sha256").update(cborEncode([CHAIN_DOMAIN, ...checkpoints.map(bodyDigestOf)])).digest("hex");

/**
 * The hex SHA-256 of the canonical CBOR array of `orynq:conduct:chain:v1` and the body digest of each checkpoint in
 * order: what a rotation pins for an ended mandate. A checkpoint's root fixes its predecessors' cursors through their
 * roots but not their labels, so the pin covers every body.
 */
export function conductChainDigest(checkpoints: readonly ConductCheckpointV1[]): string {
  const chain = snapshotList(checkpoints, "Invalid checkpoint chain").map(checkpoint => snapshotConductCheckpoint(checkpoint as ConductCheckpointV1));
  if (chain.length === 0) throw new TypeError("Invalid checkpoint chain");
  return chainDigestOf(chain);
}

/**
 * The digest of a contract's verifier keys: the SHA-256 of the canonical CBOR array of the domain
 * `orynq:conduct:verifier-keys:v1` and the [circuit name, verifier key bytes] pairs in name order.
 */
export function conductVerifierKeysDigest(keys: Readonly<Record<string, Uint8Array>>): string {
  if (typeof keys !== "object" || keys === null) throw new TypeError("Invalid verifier keys");
  const copy: Readonly<Record<string, unknown>> = { ...keys };
  const pairs = Object.keys(copy).sort().map(name => [identifier(name), snapshotBytes(copy[name], "Invalid verifier key")]);
  return createHash("sha256").update(cborEncode([KEYS_DOMAIN, pairs])).digest("hex");
}

/** Whether two replay cursors are the same cursor. */
export const conductCursorsEqual = (a: ConductReplayCursor, b: ConductReplayCursor): boolean => cursorsEqual(snapshotConductCursor(a), snapshotConductCursor(b));

/**
 * Whether `checkpoint` is the next link after `predecessor` (same network and mandate, the next height, `predecessorRoot`
 * equal to its root, start cursor equal to its end cursor), or opens its mandate's chain at height 0 where `predecessor`
 * is null.
 */
export function conductCheckpointFollows(checkpoint: ConductCheckpointV1, predecessor: ConductCheckpointV1 | null): boolean {
  return followsOf(snapshotConductCheckpoint(checkpoint), predecessor === null ? null : snapshotConductCheckpoint(predecessor));
}

/**
 * The distinct roster keys whose strict Ed25519 signature over the checkpoint's digest is among `endorsements`, up to
 * `threshold` of them. A list longer than twice the roster counts as none, an entry for a key already counted is
 * skipped, and each entry's key and signature are read once.
 */
export function conductCheckpointSigners(
  checkpoint: ConductCheckpointV1,
  trust: ConductCheckpointTrust,
  endorsements: readonly ConductCheckpointSignature[],
): ReadonlySet<string> {
  const policy = snapshotConductTrust(trust);
  const expected = snapshotConductCheckpoint(checkpoint);
  try {
    return signersOf(expected, policy, snapshotEndorsements(endorsements, MAX_ENTRIES_PER_KEY * policy.publicKeys.length));
  } catch (error) {
    if (error instanceof TypeError) return new Set();
    throw error;
  }
}

/**
 * Verifies one link of a mandate the current (last) epoch of `schedule` serves: the checkpoint names the epoch's network,
 * follows `predecessor` (null for a mandate's first checkpoint), and at least `threshold` distinct keys of the current
 * roster sign its digest.
 * Entries that are not such a signature count for nothing and veto nothing; a list longer than twice the roster is
 * refused unread. A checkpoint of a mandate an ended epoch served is refused: one link cannot show that it lies on the
 * history the rotation pinned, so such a chain is verified whole, with `verifyConductCheckpointChain`. `predecessor` must
 * itself be verified.
 */
export function verifyConductCheckpoint(
  expected: ConductCheckpointV1,
  schedule: ConductTrustSchedule,
  endorsements: readonly ConductCheckpointSignature[],
  predecessor: ConductCheckpointV1 | null,
): boolean {
  try {
    const current = snapshotConductTrustSchedule(schedule).at(-1)!;
    const checkpoint = snapshotConductCheckpoint(expected);
    if (!Object.hasOwn(current.mandates, checkpoint.mandateCommitment) || checkpoint.network !== current.network) return false;
    const policy = current.trust;
    const entries = snapshotEndorsements(endorsements, MAX_ENTRIES_PER_KEY * policy.publicKeys.length);
    const previous = predecessor === null ? null : snapshotConductCheckpoint(predecessor);
    return followsOf(checkpoint, previous) && signersOf(checkpoint, policy, entries).size >= policy.threshold;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

/**
 * Verifies a mandate's chain from its genesis under the one epoch of `schedule` that serves its mandate: the genesis names
 * that epoch's network, and every link follows the one before it, on the same network, and carries a quorum under that
 * epoch's policy. A chain whose mandate no epoch serves is refused. For a mandate of an ended epoch the chain must also end exactly at the tip the rotation pinned, by height and
 * `conductChainDigest`, so its own roster, retired, can neither extend, fork nor replace it; a mandate pinned as never
 * started has no chain.
 */
export function verifyConductCheckpointChain(links: readonly ConductCheckpointLink[], schedule: ConductTrustSchedule): boolean {
  try {
    const epochs = snapshotConductTrustSchedule(schedule);
    const bound = entryBound(epochs);
    const chain = snapshotList(links, "Invalid checkpoint chain").map(source => linkOf(source, bound));
    const genesis = chain[0];
    if (genesis === undefined || !followsOf(genesis.checkpoint, null)) return false;
    const mandate = genesis.checkpoint.mandateCommitment;
    const epoch = epochs.find(candidate => Object.hasOwn(candidate.mandates, mandate));
    if (epoch === undefined || genesis.checkpoint.network !== epoch.network) return false;
    let previous: ConductCheckpointV1 | null = null;
    for (const link of chain) {
      if (!followsOf(link.checkpoint, previous) || !hasQuorum(link, epoch.trust)) return false;
      previous = link.checkpoint;
    }
    if (epoch === epochs.at(-1)) return true;
    const tip = epoch.ended[mandate];
    return tip !== null && tip !== undefined && previous!.height === tip.height && chainDigestOf(chain.map(link => link.checkpoint)) === tip.chainDigest;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

/** One key's signing side: an endorser's, or a mandate operator's. */
export interface ConductSigner {
  readonly publicKey: string;
  /**
   * Records `digest` as what this key signed at `position` (`<mandateCommitment>:<height>`) unless one is already
   * recorded there, and returns the one recorded there. It must be atomic and durable before it returns.
   */
  readonly claim: (position: string, digest: string) => string | Promise<string>;
  /** Signs the 32-byte digest with the Ed25519 key behind `publicKey`. */
  readonly sign: (digest: Uint8Array) => Uint8Array | Promise<Uint8Array>;
}

/** A frozen copy of a signer's key and functions, each read once; a signer's other fields are not read. */
export function snapshotConductSigner(source: ConductSigner): ConductSigner {
  if (typeof source !== "object" || source === null) throw new TypeError("Invalid signer");
  const { publicKey, claim, sign } = source;
  hex(publicKey, 32);
  if (typeof claim !== "function" || typeof sign !== "function") throw new TypeError("Invalid signer");
  return Object.freeze({ publicKey, claim, sign });
}

function operatorSignedOf(checkpoint: ConductCheckpointV1, operatorPublicKey: unknown, signature: unknown): boolean {
  try {
    requirePrimeOrderPoint(hex(operatorPublicKey, 32));
    return typeof signature === "string" && signsDigest(bodyDigestOf(checkpoint), new Set([operatorPublicKey as string]), operatorPublicKey as string, signature);
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

/** Whether `signature` is `operatorPublicKey`'s strict Ed25519 signature over the checkpoint's body digest. */
export function conductOperatorSigned(checkpoint: ConductCheckpointV1, operatorPublicKey: string, signature: string): boolean {
  try {
    return operatorSignedOf(snapshotConductCheckpoint(checkpoint), operatorPublicKey, signature);
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

/**
 * The mandate operator's authorization of a checkpoint: it refuses an operator key that is no valid curve point, then
 * records the checkpoint's body digest at its mandate and height, refusing when another body is recorded there, and
 * signs the body digest. A retry of the same body signs it
 * again; an operator that signed two bodies at one position could freeze its own chain there.
 */
export async function authorizeConductCheckpoint(operator: ConductSigner, checkpoint: ConductCheckpointV1): Promise<string> {
  const { publicKey, claim, sign } = snapshotConductSigner(operator);
  requirePrimeOrderPoint(hexToBytes(publicKey));
  const body = snapshotConductCheckpoint(checkpoint);
  const digest = bodyDigestOf(body);
  const recorded = Buffer.from(digest).toString("hex");
  if (await claim(`${body.mandateCommitment}:${body.height}`, recorded) !== recorded) {
    throw new Error(`This operator already authorized another checkpoint at height ${body.height} of mandate ${body.mandateCommitment}`);
  }
  const signature = Buffer.from(await sign(digest)).toString("hex");
  if (!operatorSignedOf(body, publicKey, signature)) throw new Error("The signer returned no valid signature for the operator's key");
  return signature;
}
