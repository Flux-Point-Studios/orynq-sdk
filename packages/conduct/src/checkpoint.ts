import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hexToBytes } from "./bytes.js";
import { cborEncode } from "./cbor.js";

export interface ConductCheckpointV1 {
  readonly network: string;
  readonly contractAddress: string;
  readonly provider: string;
  readonly guardRunId: string;
  readonly mandateCommitment: string;
  readonly genesisRoot: string;
  readonly checkpointRoot: string;
  readonly traceSequence: bigint;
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

const DOMAIN = "orynq:conduct:checkpoint:v1";
const U64_MAX = (1n << 64n) - 1n;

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

function requirePrimeOrderPoint(bytes: Uint8Array): void {
  const point = ed25519.Point.fromHex(bytes, false);
  if (point.isSmallOrder() || !point.isTorsionFree()) throw new TypeError("Invalid checkpoint signing point");
}

/** The SHA-256 digest of a domain-tagged canonical CBOR array, including the pinned quorum policy. */
export function conductCheckpointDigest(checkpoint: ConductCheckpointV1, trust: ConductCheckpointTrust): Uint8Array {
  const { threshold, publicKeys } = trust;
  if (!Array.isArray(publicKeys) || !Number.isSafeInteger(threshold) || threshold < 1 ||
      threshold > publicKeys.length || new Set(publicKeys).size !== publicKeys.length) {
    throw new TypeError("Invalid checkpoint roster or threshold");
  }
  const roster = [...publicKeys].sort().map(key => {
    const bytes = hex(key, 32);
    requirePrimeOrderPoint(bytes);
    return bytes;
  });
  const { network, contractAddress, provider, guardRunId, mandateCommitment, genesisRoot,
    checkpointRoot, traceSequence, verifierKeysDigest, measurementDigest } = checkpoint;
  if (typeof traceSequence !== "bigint" || traceSequence < 0n || traceSequence > U64_MAX) {
    throw new TypeError("Invalid checkpoint trace sequence");
  }
  const body = cborEncode([
    DOMAIN, identifier(network), identifier(contractAddress), identifier(provider), identifier(guardRunId),
    hex(mandateCommitment, 32), hex(genesisRoot, 32), hex(checkpointRoot, 32), traceSequence,
    hex(verifierKeysDigest, 32), hex(measurementDigest, 32), BigInt(threshold), roster,
  ]);
  return new Uint8Array(createHash("sha256").update(body).digest());
}

// Whether `entry` is a strict Ed25519 signature over `digest` by a key of `roster`, named exactly as the roster names it.
function signsDigest(digest: Uint8Array, roster: ReadonlySet<string>, entry: unknown): entry is ConductCheckpointSignature {
  if (typeof entry !== "object" || entry === null) return false;
  const { publicKey, signature } = entry as Record<string, unknown>;
  if (typeof publicKey !== "string" || !roster.has(publicKey) || typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) return false;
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
 * Verifies endorsements for the expected context and roster supplied by the caller's trust policy: at least `threshold`
 * distinct roster keys sign the digest. Entries that are not such a signature count for nothing and veto nothing.
 */
export function verifyConductCheckpoint(
  expected: ConductCheckpointV1,
  trust: ConductCheckpointTrust,
  endorsements: readonly ConductCheckpointSignature[],
): boolean {
  try {
    const digest = conductCheckpointDigest(expected, trust);
    if (!Array.isArray(endorsements)) return false;
    const roster = new Set(trust.publicKeys);
    const signers = new Set<string>();
    for (const entry of endorsements) {
      if (signers.size >= trust.threshold) break;
      if (signsDigest(digest, roster, entry)) signers.add(entry.publicKey);
    }
    return signers.size >= trust.threshold;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}
