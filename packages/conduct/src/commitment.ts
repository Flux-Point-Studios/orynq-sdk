import { createHash } from "node:crypto";
import { bytesToHex, concatBytes } from "./bytes.js";
import { decodeMandate, encodeMandate } from "./codec.js";
import type { MandateV1 } from "./types.js";

export const MANDATE_COMMITMENT_DOMAIN = "orynq:conduct:mandate:v1|";

export function mandateCommitment(mandate: MandateV1 | Uint8Array): Uint8Array {
  let body: Uint8Array;
  if (mandate instanceof Uint8Array) {
    body = Uint8Array.from(mandate);
    decodeMandate(body);
  } else {
    body = encodeMandate(mandate);
  }
  const domain = new TextEncoder().encode(MANDATE_COMMITMENT_DOMAIN);
  return new Uint8Array(
    createHash("sha256").update(concatBytes(domain, body)).digest(),
  );
}

export function mandateCommitmentHex(mandate: MandateV1 | Uint8Array): string {
  return bytesToHex(mandateCommitment(mandate));
}

export const MANDATE_ATOMS_DOMAIN = "orynq:conduct:mandate-atoms:v1";

const u64le = (value: bigint): Uint8Array => Uint8Array.from({ length: 8 }, (_, i) => Number((value >> BigInt(8 * i)) & 0xffn));

/**
 * K, the atoms commitment the conduct circuits and the replay contract hold: SHA-256 of the domain zero-padded to 32
 * bytes, the mandate commitment C, notBefore and notAfter (u64 little-endian), SHA-256 of the asset's UTF-8, the cap
 * and the window (u64 little-endian), the egress mode byte, the counterparty allowlist root and the egress allowlist root.
 */
export function mandateAtomsCommitment(mandate: MandateV1): Uint8Array {
  // One encoding of the caller's mandate, read once; C and the atoms are both taken from it.
  const body = encodeMandate(mandate);
  const snapshot = decodeMandate(body);
  const commitment = mandateCommitment(body);
  const domain = new Uint8Array(32);
  domain.set(new TextEncoder().encode(MANDATE_ATOMS_DOMAIN));
  const { validityWindow, spendCap, egressPolicy } = snapshot;
  return new Uint8Array(createHash("sha256").update(concatBytes(
    domain, commitment, u64le(validityWindow.notBefore), u64le(validityWindow.notAfter),
    createHash("sha256").update(spendCap.asset, "utf8").digest(), u64le(spendCap.amount), u64le(spendCap.windowSeconds),
    Uint8Array.of(Number(egressPolicy.mode)), snapshot.counterpartyAllowlistRoot, egressPolicy.allowlistRoot,
  )).digest());
}
