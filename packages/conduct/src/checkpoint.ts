import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hexToBytes } from "./bytes.js";
import { cborEncode, type CborValue } from "./cbor.js";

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
const U64_MAX = (1n << 64n) - 1n;
// The longest endorsement list verification reads, as entries per roster key.
const MAX_ENTRIES_PER_KEY = 2;
const COUNTERS = ["nextGuardSequence", "nextTraceSequence", "windowIndex", "spent", "lastTimestamp", "lastGuardClock"] as const;

function identifier(value: string): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]{1,256}$/.test(value)) throw new TypeError("Invalid checkpoint identifier");
  return value;
}

function hex(value: string, bytes: number): Uint8Array {
  if (typeof value !== "string" || value.length !== bytes * 2 || /[^0-9a-f]/.test(value)) {
    throw new TypeError("Invalid checkpoint hex");
  }
  return hexToBytes(value);
}

function u64(value: bigint, name: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) throw new TypeError(`Invalid checkpoint ${name}`);
  return value;
}

function cursorBody(cursor: ConductReplayCursor): [Uint8Array, ...bigint[]] {
  if (typeof cursor !== "object" || cursor === null) throw new TypeError("Invalid checkpoint cursor");
  return [hex(cursor.traceRoot, 32), ...COUNTERS.map(name => u64(cursor[name], name))];
}

/** Whether two replay cursors are the same cursor. */
export const conductCursorsEqual = (a: ConductReplayCursor, b: ConductReplayCursor): boolean =>
  a.traceRoot === b.traceRoot && COUNTERS.every(name => a[name] === b[name]);

function requirePrimeOrderPoint(bytes: Uint8Array): void {
  const point = ed25519.Point.fromHex(bytes, false);
  if (point.isSmallOrder() || !point.isTorsionFree()) throw new TypeError("Invalid checkpoint signing point");
}

/**
 * The checkpoint's root: the SHA-256 of a domain-tagged canonical CBOR array of its mandate, height, predecessor root
 * and start and end cursors. Through the predecessor root it commits to the whole chain below it. A checkpoint at height
 * 0, and only there, has the genesis predecessor root and starts at `CONDUCT_GENESIS_CURSOR`.
 */
export function conductCheckpointRoot(checkpoint: ConductCheckpointV1): string {
  const { mandateCommitment, height, predecessorRoot, start, end } = checkpoint;
  const body = [ROOT_DOMAIN, hex(mandateCommitment, 32), u64(height, "height"), hex(predecessorRoot, 32), cursorBody(start), cursorBody(end)];
  if ((height === 0n) !== (predecessorRoot === CONDUCT_CHAIN_GENESIS_ROOT) || (height === 0n && !conductCursorsEqual(start, CONDUCT_GENESIS_CURSOR))) {
    throw new TypeError("A checkpoint starts at the chain genesis at height 0 and only there");
  }
  return createHash("sha256").update(cborEncode(body)).digest("hex");
}

// The threshold and lexicographically sorted raw public keys of a trust policy whose threshold exceeds half its roster.
function trustBody(trust: ConductCheckpointTrust): [bigint, Uint8Array[]] {
  const { threshold, publicKeys } = trust;
  if (!Array.isArray(publicKeys) || !Number.isSafeInteger(threshold) || 2 * threshold <= publicKeys.length ||
      threshold > publicKeys.length || new Set(publicKeys).size !== publicKeys.length) {
    throw new TypeError("Invalid checkpoint roster or threshold");
  }
  const roster = [...publicKeys].sort().map(key => {
    const bytes = hex(key, 32);
    requirePrimeOrderPoint(bytes);
    return bytes;
  });
  return [BigInt(threshold), roster];
}

// The checkpoint's context, mandate, height, predecessor root and root, in the order both of its digests carry them.
function bodyFields(checkpoint: ConductCheckpointV1): CborValue[] {
  const { network, contractAddress, provider, guardRunId, mandateCommitment, height, predecessorRoot, verifierKeysDigest, measurementDigest } = checkpoint;
  return [
    identifier(network), identifier(contractAddress), identifier(provider), identifier(guardRunId), hex(mandateCommitment, 32), u64(height, "height"),
    hex(predecessorRoot, 32), hex(conductCheckpointRoot(checkpoint), 32), hex(verifierKeysDigest, 32), hex(measurementDigest, 32),
  ];
}

/**
 * The SHA-256 digest of a domain-tagged canonical CBOR array of the checkpoint's context, its mandate, height,
 * predecessor root and root, and the pinned quorum policy. The threshold must exceed half the roster.
 */
export function conductCheckpointDigest(checkpoint: ConductCheckpointV1, trust: ConductCheckpointTrust): Uint8Array {
  const policy = trustBody(trust);
  return new Uint8Array(createHash("sha256").update(cborEncode([DOMAIN, ...bodyFields(checkpoint), ...policy])).digest());
}

/** The hex SHA-256 of the canonical CBOR array of `orynq:conduct:trust:v1`, the threshold and the sorted raw roster. */
export function conductTrustDigest(trust: ConductCheckpointTrust): string {
  return createHash("sha256").update(cborEncode([TRUST_DOMAIN, ...trustBody(trust)])).digest("hex");
}

/**
 * What a mandate's operator signs to authorize a checkpoint: the SHA-256 of the canonical CBOR array of
 * `orynq:conduct:checkpoint-body:v1` and every checkpoint field but the endorsements (its context, mandate, height,
 * predecessor root, and through its root both cursors).
 */
export function conductCheckpointBodyDigest(checkpoint: ConductCheckpointV1): Uint8Array {
  return new Uint8Array(createHash("sha256").update(cborEncode([BODY_DOMAIN, ...bodyFields(checkpoint)])).digest());
}

/**
 * The digest of a contract's verifier keys: the SHA-256 of the canonical CBOR array of the domain
 * `orynq:conduct:verifier-keys:v1` and the [circuit name, verifier key bytes] pairs in name order.
 */
export function conductVerifierKeysDigest(keys: Readonly<Record<string, Uint8Array>>): string {
  const pairs = Object.keys(keys).sort().map(name => {
    const key = keys[name];
    if (!(key instanceof Uint8Array)) throw new TypeError("Invalid verifier key");
    return [identifier(name), key];
  });
  return createHash("sha256").update(cborEncode([KEYS_DOMAIN, pairs])).digest("hex");
}

/**
 * Whether `checkpoint` is the next link after `predecessor` (same mandate, the next height, `predecessorRoot` equal to
 * its root, start cursor equal to its end cursor), or opens its mandate's chain at height 0 where `predecessor` is null.
 */
export function conductCheckpointFollows(checkpoint: ConductCheckpointV1, predecessor: ConductCheckpointV1 | null): boolean {
  if (predecessor === null) return checkpoint.height === 0n;
  return checkpoint.mandateCommitment === predecessor.mandateCommitment && checkpoint.height === predecessor.height + 1n &&
    checkpoint.predecessorRoot === conductCheckpointRoot(predecessor) && conductCursorsEqual(checkpoint.start, predecessor.end);
}

// Whether `entry` is a strict Ed25519 signature over `digest` by a key of `roster`, named exactly as the roster names it.
function signsDigest(digest: Uint8Array, roster: ReadonlySet<string>, publicKey: string, signature: string): boolean {
  if (!roster.has(publicKey) || !/^[0-9a-f]{128}$/.test(signature)) return false;
  const bytes = hexToBytes(signature);
  try {
    requirePrimeOrderPoint(bytes.subarray(0, 32));
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
  return ed25519.verify(bytes, digest, hex(publicKey, 32), { zip215: false });
}

/**
 * The distinct roster keys whose strict Ed25519 signature over the checkpoint's digest is among `endorsements`, up to
 * `threshold` of them. A list longer than twice the roster is read as none, an entry for a key already counted is
 * skipped, and each entry's key and signature are read once.
 */
export function conductCheckpointSigners(
  checkpoint: ConductCheckpointV1,
  trust: ConductCheckpointTrust,
  endorsements: readonly ConductCheckpointSignature[],
): ReadonlySet<string> {
  const digest = conductCheckpointDigest(checkpoint, trust);
  const signers = new Set<string>();
  if (!Array.isArray(endorsements) || endorsements.length > MAX_ENTRIES_PER_KEY * trust.publicKeys.length) return signers;
  const roster = new Set(trust.publicKeys);
  for (const entry of endorsements) {
    if (signers.size >= trust.threshold) break;
    if (typeof entry !== "object" || entry === null) continue;
    // Read once: a getter must not name one key to the check and another to the count.
    const { publicKey, signature } = entry as { readonly publicKey: unknown; readonly signature: unknown };
    if (typeof publicKey !== "string" || typeof signature !== "string" || signers.has(publicKey)) continue;
    if (signsDigest(digest, roster, publicKey, signature)) signers.add(publicKey);
  }
  return signers;
}

/**
 * Verifies endorsements for the expected checkpoint and the roster supplied by the caller's trust policy: the checkpoint
 * follows `predecessor` (null for a mandate's first checkpoint), and at least `threshold` distinct roster keys sign its
 * digest. Entries that are not such a signature count for nothing and veto nothing; a list longer than twice the roster
 * is refused unread. `predecessor` must itself be verified: `verifyConductCheckpointChain` walks a chain from the genesis.
 */
export function verifyConductCheckpoint(
  expected: ConductCheckpointV1,
  trust: ConductCheckpointTrust,
  endorsements: readonly ConductCheckpointSignature[],
  predecessor: ConductCheckpointV1 | null,
): boolean {
  try {
    return conductCheckpointFollows(expected, predecessor) && conductCheckpointSigners(expected, trust, endorsements).size >= trust.threshold;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

/** Verifies a mandate's chain from its genesis: every link follows the one before it and carries a quorum. */
export function verifyConductCheckpointChain(links: readonly ConductCheckpointLink[], trust: ConductCheckpointTrust): boolean {
  return Array.isArray(links) && links.length > 0 && links.every((link, index) => typeof link === "object" && link !== null &&
    verifyConductCheckpoint(link.checkpoint, trust, link.endorsements, index === 0 ? null : links[index - 1]!.checkpoint));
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

/** Whether `signature` is `operatorPublicKey`'s strict Ed25519 signature over the checkpoint's body digest. */
export function conductOperatorSigned(checkpoint: ConductCheckpointV1, operatorPublicKey: string, signature: string): boolean {
  try {
    requirePrimeOrderPoint(hex(operatorPublicKey, 32));
    return typeof signature === "string" && signsDigest(conductCheckpointBodyDigest(checkpoint), new Set([operatorPublicKey]), operatorPublicKey, signature);
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

/**
 * The mandate operator's authorization of a checkpoint: it records the checkpoint's body digest at its mandate and
 * height, refusing when another body is recorded there, and signs the body digest. A retry of the same body signs it
 * again; an operator that signed two bodies at one position could freeze its own chain there.
 */
export async function authorizeConductCheckpoint(operator: ConductSigner, checkpoint: ConductCheckpointV1): Promise<string> {
  const digest = conductCheckpointBodyDigest(checkpoint);
  const recorded = Buffer.from(digest).toString("hex");
  if (await operator.claim(`${checkpoint.mandateCommitment}:${checkpoint.height}`, recorded) !== recorded) {
    throw new Error(`This operator already authorized another checkpoint at height ${checkpoint.height} of mandate ${checkpoint.mandateCommitment}`);
  }
  const signature = Buffer.from(await operator.sign(digest)).toString("hex");
  if (!conductOperatorSigned(checkpoint, operator.publicKey, signature)) throw new Error("The signer returned no valid signature for the operator's key");
  return signature;
}
