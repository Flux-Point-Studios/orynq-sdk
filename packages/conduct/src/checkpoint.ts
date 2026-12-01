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

/** Verifies endorsements for the expected context and roster supplied by the caller's trust policy. */
export function verifyConductCheckpoint(
  expected: ConductCheckpointV1,
  trust: ConductCheckpointTrust,
  endorsements: readonly ConductCheckpointSignature[],
): boolean {
  try {
    const digest = conductCheckpointDigest(expected, trust);
    if (!Array.isArray(endorsements) || endorsements.length < trust.threshold || endorsements.length > trust.publicKeys.length) return false;
    const roster = new Set(trust.publicKeys);
    const seen = new Set<string>();
    for (const { publicKey, signature } of endorsements) {
      if (!roster.has(publicKey) || seen.has(publicKey)) return false;
      const bytes = hex(signature, 64);
      requirePrimeOrderPoint(bytes.subarray(0, 32));
      if (!ed25519.verify(bytes, digest, hex(publicKey, 32), { zip215: false })) return false;
      seen.add(publicKey);
    }
    return true;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}
