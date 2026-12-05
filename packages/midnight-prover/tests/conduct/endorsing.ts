import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import {
  conductCheckpointBodyDigest, conductVerifierKeysDigest, mandateCommitmentHex,
  type ConductCheckpoint, type ConductCheckpointLink, type ConductCheckpointTrust, type ConductTrustSchedule, type MandateV1, type MandateV2,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { endorseReplayCheckpoint, type ConductEndorser, type ReplayBuild, type ReplayEndorsementEvidence } from "../../src/conduct-replay.js";
import { REPLAY_FIXTURE_KEYS, type ReplayDeployment } from "./replay.js";

/** The Ed25519 key with a seed of 32 bytes of `seed`, and its raw public key in hex. */
export const keyOf = (seed: number) => {
  const privateKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seed)]) });
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
};
export type FixtureKey = ReturnType<typeof keyOf>;

export const ROSTER = [1, 2, 3].map(keyOf);
export const TRUST: ConductCheckpointTrust = { publicKeys: ROSTER.map(k => k.publicKey), threshold: 2 };
/** The mandate operator, the guard runner whose key authorizes each checkpoint. */
export const OPERATOR = keyOf(21);
export const PINNED_KEYS = conductVerifierKeysDigest(REPLAY_FIXTURE_KEYS);
/** A one-epoch schedule on `network` under `trust` serving `mandate`, operated by `operator`. */
export const scheduleOf = (mandate: MandateV1, trust: ConductCheckpointTrust = TRUST, operator: string = OPERATOR.publicKey, network = "undeployed"): ConductTrustSchedule =>
  [{ network, trust, mandates: { [mandateCommitmentHex(mandate)]: operator }, ended: {} }];

/** A signer for `key` whose claim record is `claimed`, counting the claims it makes and the digests it signs. */
export function signerOf(key: FixtureKey) {
  const s = {
    publicKey: key.publicKey, claimed: new Map<string, string>(), claims: 0, signed: 0,
    claim: (position: string, digest: string) => {
      s.claims += 1;
      if (!s.claimed.has(position)) s.claimed.set(position, digest);
      return s.claimed.get(position)!;
    },
    sign: (digest: Uint8Array) => {
      s.signed += 1;
      return new Uint8Array(sign(null, digest, key.privateKey));
    },
  };
  return s;
}

/** Endorsers for `keys` (the roster by default), pinned to `schedule` (by default `mandate`'s one-epoch schedule) and the fixture verifier keys. */
export const endorsersFor = (mandate: MandateV1, schedule: ConductTrustSchedule = scheduleOf(mandate), keys: readonly FixtureKey[] = ROSTER) =>
  keys.map(key => Object.assign(signerOf(key), { verifierKeysDigest: PINNED_KEYS, trustSchedule: schedule }) satisfies ConductEndorser);

/** `OPERATOR`'s signature over the checkpoint's body, made without an operator's claim record. */
export const operatorSignature = (checkpoint: ConductCheckpoint, key: FixtureKey = OPERATOR) =>
  sign(null, conductCheckpointBodyDigest(checkpoint), key.privateKey).toString("hex");

/** What an endorser reads for a checkpoint replayed by `d`; `endorse` adds `OPERATOR`'s authorization unless it is given. */
export type ReplayRead = Omit<ReplayEndorsementEvidence, "operatorSignature"> & { readonly operatorSignature?: string };
export const readOf = (mandate: MandateV1 | MandateV2, d: ReplayDeployment, predecessor: ConductCheckpointLink | null = null, contractState = d.contractState()): ReplayRead =>
  ({ mandate, deployTransaction: d.deployTransaction, contractState, predecessor });

/** `endorser`'s endorsement of `checkpoint` from what it read, authorized by `OPERATOR` unless `read` says otherwise. */
export const endorse = (build: ReplayBuild, endorser: ConductEndorser, checkpoint: ConductCheckpoint, read: ReplayRead) =>
  endorseReplayCheckpoint(endorser, checkpoint, build, { operatorSignature: operatorSignature(checkpoint), ...read });
