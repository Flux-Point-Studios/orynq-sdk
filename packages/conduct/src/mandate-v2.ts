import { createHash } from "node:crypto";
import { buildAllowlistRoot, buildAllowlistRootV2 } from "./allowlist.js";
import { bytesToHex, concatBytes, equalBytes } from "./bytes.js";
import { decodeMandate, encodeMandate } from "./codec.js";
import { MandateError } from "./errors.js";
import { EGRESS_DENY_ALL, ZERO_ROOT_32, type MandateV1 } from "./types.js";

export const MANDATE_V2_COMMITMENT_DOMAIN = "orynq:conduct:mandate:v2|";

/**
 * A v1 mandate and the roots of its v2 allowlist trees (`buildAllowlistRootV2` of the lists its v1 roots commit), which
 * the conduct v2 circuits walk. Its v1 fields and their CBOR are the v1 mandate's, unchanged.
 */
export interface MandateV2 extends MandateV1 {
  readonly counterpartyAllowlistRootV2: Uint8Array;
  readonly egressAllowlistRootV2: Uint8Array;
}

/** The member lists a mandate's allowlist roots commit; no egress list under deny-all. */
export interface MandateAllowlists {
  readonly counterparties: readonly string[];
  readonly egress?: readonly string[];
}

const badRoot = (message: string) => new MandateError("SCHEMA_BAD_ROOT", message);
const isZero = (root: Uint8Array) => equalBytes(root, ZERO_ROOT_32);

function root32(value: unknown, what: string): Uint8Array {
  if (!(value instanceof Uint8Array) || value.length !== 32) throw badRoot(`${what} must be exactly 32 bytes`);
  return Uint8Array.from(value);
}

// One read of the caller's mandate: its v1 CBOR (validated by decoding it back) and copies of its v2 roots, each zero
// exactly when the v1 root beside it is, so deny-all egress has the zero v2 root.
function snapshotMandateV2(m: MandateV2): { v1: MandateV1; body: Uint8Array; counterparty: Uint8Array; egress: Uint8Array } {
  const { counterpartyAllowlistRootV2, egressAllowlistRootV2, ...fields } = m;
  const body = encodeMandate(fields);
  const v1 = decodeMandate(body);
  const counterparty = root32(counterpartyAllowlistRootV2, "counterpartyAllowlistRootV2");
  const egress = root32(egressAllowlistRootV2, "egressAllowlistRootV2");
  if (isZero(counterparty) !== isZero(v1.counterpartyAllowlistRoot)) throw badRoot("the counterparty v2 root must be zero exactly when the v1 root is");
  if (isZero(egress) !== isZero(v1.egressPolicy.allowlistRoot)) throw badRoot("the egress v2 root must be zero exactly when the v1 root is");
  return { v1, body, counterparty, egress };
}

// The v2 roots of the lists, after checking that their v1 roots are the mandate's.
function rootsV2(v1: MandateV1, lists: MandateAllowlists): { counterparty: Uint8Array; egress: Uint8Array } {
  const counterparties = Array.from(lists.counterparties);
  const egress = lists.egress === undefined ? undefined : Array.from(lists.egress);
  if (!equalBytes(buildAllowlistRoot(counterparties), v1.counterpartyAllowlistRoot)) throw badRoot("the counterparty list does not hash to the mandate's counterparty root");
  if (v1.egressPolicy.mode === EGRESS_DENY_ALL) {
    if (egress !== undefined && egress.length > 0) throw badRoot("a deny-all mandate takes no egress list");
    return { counterparty: buildAllowlistRootV2(counterparties), egress: new Uint8Array(ZERO_ROOT_32) };
  }
  if (egress === undefined || !equalBytes(buildAllowlistRoot(egress), v1.egressPolicy.allowlistRoot)) throw badRoot("the egress list does not hash to the mandate's egress root");
  return { counterparty: buildAllowlistRootV2(counterparties), egress: buildAllowlistRootV2(egress) };
}

/** Issues the v2 mandate of a v1 mandate and the lists its roots commit; refuses lists whose v1 roots are not the mandate's. */
export function issueMandateV2(mandate: MandateV1, lists: MandateAllowlists): MandateV2 {
  const v1 = decodeMandate(encodeMandate(mandate));
  const { counterparty, egress } = rootsV2(v1, lists);
  return { ...v1, counterpartyAllowlistRootV2: counterparty, egressAllowlistRootV2: egress };
}

/** Refuses a v2 mandate outside the schema: a v1 rule broken, a v2 root not 32 bytes, or a v2 root zero apart from its v1 root. */
export function validateMandateV2(m: MandateV2): void {
  snapshotMandateV2(m);
}

/** Refuses a v2 mandate whose roots, v1 or v2, are not those of `lists`. */
export function checkMandateV2Lists(m: MandateV2, lists: MandateAllowlists): void {
  const { v1, counterparty, egress } = snapshotMandateV2(m);
  const expected = rootsV2(v1, lists);
  if (!equalBytes(expected.counterparty, counterparty) || !equalBytes(expected.egress, egress)) throw badRoot("the mandate's v2 roots are not those of the lists");
}

/** C2, the v2 mandate commitment: SHA-256 of `orynq:conduct:mandate:v2|`, the v1 CBOR and the counterparty and egress v2 roots. */
export function mandateCommitmentV2(m: MandateV2): Uint8Array {
  const { body, counterparty, egress } = snapshotMandateV2(m);
  return new Uint8Array(createHash("sha256").update(concatBytes(new TextEncoder().encode(MANDATE_V2_COMMITMENT_DOMAIN), body, counterparty, egress)).digest());
}

export function mandateCommitmentV2Hex(m: MandateV2): string {
  return bytesToHex(mandateCommitmentV2(m));
}
