# Conduct checkpoint replay v1

The experimental Compact contract replays one checkpoint of one to three consecutive guard events under one mandate. It accepts the existing `st_pa`, `st_pd4`, and `st_ea` byte-opening profiles. These profiles cover synthetic timestamps of one digit. They exercise the transition and proof pipeline on the SDK's pinned Ledger 8 toolchain.

Each call proves the canonical action and verdict and matches the next root pinned at deployment. It reads the previous window and spend from ledger state, charges approved payments to that window, and preserves spend on a refusal or approved egress. A new window starts at zero. The final transition closes the checkpoint.

## Checkpoint chain

A mandate's checkpoints form one chain, and a checkpoint starts where the one below it ended. The constructor takes the mandate atoms, the checkpoint's `height` in the chain, its `predecessor` root, the start cursor, the target roots and their count. The cursor (`ReplayCursor`) is the replay's whole carried state: the trace's rolling root, the next guard log sequence, the least trace sequence the next event may carry, the spend window, the spend approved in it, and the last action and guard clocks. The constructor writes it into the ledger fields the circuits read (`latestRoot`, `nextSequence`, `nextTraceSequence`, `windowIndex`, `spent`, `lastTimestamp`, `lastGuardClock`), so the first event of a checkpoint is held to the same rules as every later one: it opens from the start root, carries the next guard sequence, has a trace sequence at or above the floor, moves no clock or window backwards, and states the start spend as its prior spend in the start window. `height`, `predecessor` and the start cursor itself (`start`) are sealed and never read by a circuit: the working fields show only where the replay ended, and the sealed `start` keeps where it began.

The first checkpoint of a mandate starts at the genesis cursor (`CONDUCT_GENESIS_CURSOR` in the conduct package: the process-trace genesis root, guard and trace sequence 0, window 0, no spend, zero clocks) with the genesis predecessor root `CONDUCT_CHAIN_GENESIS_ROOT`. Every later checkpoint starts at its predecessor's end cursor, as the predecessor's ledger holds it once its replay completes. `ConductCheckpointV1` carries the height, predecessor root and both cursors, and the endorsement digest covers the mandate, height, predecessor root and checkpoint root.

The deploy state is the deployer's: a ledger deploy runs no proof, so the contract cannot tell a genesis cursor from any other. Two things make the chain one. The checkpoint verifier in the conduct package refuses a checkpoint whose height, predecessor root or start cursor is not its predecessor's (and, at height 0, the genesis), whatever its endorsements. Endorsers never sign two different checkpoint roots at one mandate and height (`endorseConductCheckpoint` records the root before it signs), and the threshold exceeds half the roster, so two roots at one position reach a quorum only if at least `2 * threshold - roster size` endorsers equivocate. Under that bound, a verifier who follows one chain from genesis counts every approved payment of the mandate once, and the spend in any window stays within the cap.

A deployment at a lower spend, or past an earlier approval, can replay to the same working fields as an honest one, and a deployment for other mandate atoms runs circuits that enforce them against the named mandate's events, so the endorser checks what the constructor sealed. `endorseConductCheckpoint` takes the named mandate, the contract's state as the endorser read it, and the predecessor with its endorsements, and before it claims the position refuses unless the predecessor carries a quorum, the sealed `mandate` is the named mandate's atoms commitment K (`mandateAtomsCommitment`), the sealed height, predecessor root and start cursor are the checkpoint's, the replay completed at the checkpoint's end cursor, every operation's verifier key is the pinned replay build's, and the maintenance committee is empty, so the keys cannot be replaced after deployment. `tests/conduct/replay.ts` builds that view from a Ledger 8 or Ledger 9 contract state. Reading it from a finalized block remains the integration's; the conduct package README states the obligations.

## Verification boundary

A verifier needs the endorsed chain from genesis and the verifier key set before relying on a proof. The quorum verifier in the conduct package covers endorsement bytes against a trusted roster supplied by its caller. Authenticating principal issuance, ledger finality, hardware evidence, independent observation, and linkage to a workflow trace are integrations still required.

The replay expects the next guard event to open directly from the prior rolling root. A general process trace may interleave other events, which the replay cannot step over, and a mandate's first guard event must open from the process-trace genesis root. The current profiles cover approved payment, spend-cap refusal and approved egress. Missing allowlist membership is unprovable with these profiles. A refused or unavailable proof supplies no evidence of a breach. Timestamps and spend are public. Spend represents guard authorizations and actual effects require executor receipts.

## Tests

`tests/conduct/replay-v1.test.ts` replays the fixture checkpoints; `checkpoint-chain.test.ts` deploys checkpoints at genesis and at a predecessor's end cursor and drives the split-checkpoint attack through the contract and the conduct package's chain verifier and endorser. `replay-mutants.test.ts` refuses, in the generated JS and in the compiled constraints with every JS assert stripped, a trace sequence, an action clock, a guard clock or a window that moves backwards, within a checkpoint and across one, a restarted guard sequence, and spend restated at zero after the predecessor's; and it kills every replay mutant in `circuits/conduct/mutants.json` (each order assert, and each start cursor field left at zero by the constructor) with the compiled unit as the control. `replay_clock_unordered` is mock-compiled: the unit's constraints refuse an action clock that runs backwards and the mutant's accept it. A discrimination run swaps the replay unit for it and must fail:

```sh
CONDUCT_REPLAY_UNIT=mutants/replay_clock_unordered pnpm exec vitest run --config packages/midnight-prover/vitest.conduct.config.mts packages/midnight-prover/tests/conduct/replay-mutants.test.ts -t "refuses every backwards"
```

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
