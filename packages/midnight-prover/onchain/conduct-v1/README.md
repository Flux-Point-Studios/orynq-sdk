# Conduct checkpoint replay v1

The experimental Compact contract replays a selected checkpoint of one to three consecutive guard events under one mandate. It accepts the existing `st_pa`, `st_pd4`, and `st_ea` byte-opening profiles. These profiles cover synthetic timestamps of one digit. They exercise the transition and proof pipeline on the SDK's pinned Ledger 8 toolchain.

Each call proves the canonical action and verdict and matches the next root pinned at deployment. It reads the previous window and spend from ledger state, charges approved payments to that window, and preserves spend on a refusal or approved egress. A new window starts at zero. The final transition closes the checkpoint.

## Verification boundary

The contract checks a caller-selected checkpoint. A verifier needs to authenticate its deployment, mandate, genesis, expected end, and verifier key set before relying on a proof. The quorum verifier in the conduct package covers endorsement bytes against a trusted roster supplied by its caller. Authenticating principal issuance, ledger finality, hardware evidence, independent observation, and linkage to a workflow trace are integrations still required.

The replay expects the next guard event to open directly from the prior rolling root. A general process trace may interleave other events. The current profiles cover approved payment, spend-cap refusal and approved egress. Missing allowlist membership is unprovable with these profiles. A refused or unavailable proof supplies no evidence of a breach. Timestamps and spend are public. Spend represents guard authorizations and actual effects require executor receipts.

## Local rehearsal

Run the existing build command with the pinned Compact and ZKIR tools. It emits source and circuits under `conduct-managed/replay` and checks their hashes against `circuits/conduct/pins.json`. The conduct Vitest suite checks the compiled constraints with generated JavaScript assertions stripped.

From the midnight-prover package directory, generate real keys and run the local ledger rehearsal with pinned parameters in `MIDNIGHT_PP` and the built Rust verifier in `ORYNQ_MIDNIGHT_NATIVE_VERIFIER`.

```sh
pnpm build:conduct
(
  cd conduct-managed/replay/source
  "${COMPACTC:-compactc}" replay.compact ../../replay-keyed
)
pnpm exec tsx tests/conduct-replay.integration.ts conduct-managed/replay-keyed "$MIDNIGHT_PP"
```

The integration requires Rust verification of each serialized proof, refusal of an altered proof, and successful ledger execution and cursor, root, and spend readback after each transaction. It also checks that reapplying the last transaction leaves the checkpoint unchanged. This uses a local Ledger 8 state and synthetic actions. A network deployment requires matching its active toolchain and proving parameters.

## Ledger 9

Midnight runs ledger 9 since 2026-11-06 (mainnet) and 2026-11-09 (preprod). The same keyed build deploys and proves under it: `tests/conduct/replay-ledger9.ts` builds the ledger 9 deploy (the constructor's state with each circuit's compactc 0.31.1 verifier key, which ledger 9 accepts) and each step's ledger 9 call, partitioned with the chain's ledger 9 parameters, and proves it with zkir-v2 at k=17.

```sh
pnpm exec tsx tests/conduct-replay-ledger9.integration.ts conduct-managed/replay-keyed "$MIDNIGHT_PP"
```

It deploys, applies all three steps with real proofs on a local ledger 9 state, checks the cursor, root and spend after each, and refuses a replayed call without changing the checkpoint. The ledger's WASM build does not verify contract proofs, so this run does not show a proof valid: the node does, before submission, through the submitter's `validateOnNode`, which `anchors-midnight-submit/rehearsal/conduct-preprod.ts` runs on preprod with the exact bytes (accepted) and with one proof bit flipped (refused).
