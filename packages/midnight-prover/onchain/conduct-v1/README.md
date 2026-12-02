# Conduct checkpoint replay v1

The experimental Compact contract replays one checkpoint of one to three consecutive guard events under one mandate. It accepts the existing `st_pa`, `st_pd4`, and `st_ea` byte-opening profiles. These profiles cover synthetic timestamps of one digit. They exercise the transition and proof pipeline on the SDK's pinned Ledger 8 toolchain.

Each call proves the canonical action and verdict and matches the next root pinned at deployment. It reads the previous window and spend from ledger state, charges approved payments to that window, and preserves spend on a refusal or approved egress. A new window starts at zero. The final transition closes the checkpoint.

## Checkpoint chain

A mandate's checkpoints form one chain, and a checkpoint starts where the one below it ended. The constructor takes the mandate atoms, the checkpoint's `height` in the chain, its `predecessor` root, the start cursor, the target roots and their count. The cursor (`ReplayCursor`) is the replay's whole carried state: the trace's rolling root, the next guard log sequence, the least trace sequence the next event may carry, the spend window, the spend approved in it, and the last action and guard clocks. The constructor writes it into the ledger fields the circuits read (`latestRoot`, `nextSequence`, `nextTraceSequence`, `windowIndex`, `spent`, `lastTimestamp`, `lastGuardClock`), so the first event of a checkpoint is held to the same rules as every later one: it opens from the start root, carries the next guard sequence, has a trace sequence at or above the floor, moves no clock or window backwards, and states the start spend as its prior spend in the start window. `height`, `predecessor` and the start cursor itself (`start`) are sealed and never read by a circuit: the working fields show only where the replay ended, and the sealed `start` keeps where it began.

The first checkpoint of a mandate starts at the genesis cursor (`CONDUCT_GENESIS_CURSOR` in the conduct package: the process-trace genesis root, guard and trace sequence 0, window 0, no spend, zero clocks) with the genesis predecessor root `CONDUCT_CHAIN_GENESIS_ROOT`. Every later checkpoint starts at its predecessor's end cursor, as the predecessor's ledger holds it once its replay completes. `ConductCheckpointV1` carries the height, predecessor root and both cursors, and the endorsement digest covers the mandate, height, predecessor root and checkpoint root.

The deploy state is the deployer's: a ledger deploy runs no proof, so the contract cannot tell a genesis cursor from any other. Two things make the chain one. The checkpoint verifier in the conduct package refuses a checkpoint whose height, predecessor root or start cursor is not its predecessor's (and, at height 0, the genesis), whatever its endorsements. Endorsers never sign two different endorsement digests at one mandate and height (`endorseReplayCheckpoint` records the digest before it signs), and each roster's threshold exceeds half of it, so two digests at one position reach a quorum only if at least `2 * threshold - roster size` endorsers equivocate. Under that bound, a verifier who follows one chain from genesis counts every approved payment of the mandate once, and the spend in any window stays within the cap.

A Midnight deploy runs no proof and accepts any initial state, so a check of the contract's current fields can be beaten by forging them at deploy: a deploy state already complete past a payment with its spend dropped, a genesis start sealed beside working fields already past an approval, other mandate atoms, or a maintenance authority that can replace a verifier key (threshold 0 needs no signature; a one-key committee can swap a key, restore it and drop to no committee, which only the counter records). The endorser therefore binds the initial state as a whole.

## Endorsing a checkpoint

`endorseReplayCheckpoint(endorser, checkpoint, build, evidence)` in `src/conduct-replay.ts` (exported as `@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay`) is the endorser-side signer. The endorser pins the replay build's verifier keys digest, a trust schedule (`[{ trust, anchors }]`, roster eras in rotation order with the last one current, each later era anchoring the chain tip of every mandate it continues; see the conduct package README), and for each mandate commitment it serves the operator's Ed25519 key. No request supplies a trust policy, and the endorser signs only under the current epoch's. `build` is the replay build the endorser compiled from the pinned sources (its generated contract and each circuit's verifier key). `evidence` holds the mandate the checkpoint names, the finalized transaction that deployed the checkpoint's contract, the contract's state at its address now (each read with the ledger, 8 or 9, that its own header tag names, through anchors-midnight's `taggedLedger`, so a Ledger 8 deploy read after the Ledger 9 upgrade is read correctly), the operator's signature over the checkpoint's body, and the predecessor with its endorsements. The signer copies every argument once, field by field with type checks, and reads only the copies after (a getter or Proxy cannot show one value to a check and another to a digest). Before it claims the position, it refuses unless:

- the checkpoint follows its predecessor, and the current epoch admits that predecessor (`requireConductContinuation`): if the epoch anchors the checkpoint's mandate, only the anchored tip itself, by height and root, or a later checkpoint with a quorum under the current policy, and nothing at or below the anchored height; otherwise a genesis, or a predecessor with a quorum under the current policy. A retired roster's quorum admits nothing, so its keys, once retired or compromised, cannot carry a forged predecessor into the current epoch at any height (a predecessor's quorum stands for its own continuity while fewer than `threshold` current endorsers misbehave; `verifyConductCheckpointChain` checks a whole chain under the same schedule without that assumption);
- the endorser's key is on the current roster;
- the mandate's pinned operator signed the checkpoint's body (`conductCheckpointBodyDigest`): made-up guard events, and every label of the checkpoint (provider, guard run id, measurement digest and the rest), carry the operator's authority or nothing;
- the mandate's commitment is the checkpoint's, and `build`'s verifier keys digest is both the endorser's pinned `verifierKeysDigest` and the checkpoint's;
- the transaction deploys the checkpoint's contract address exactly once and is of the checkpoint's network, and that deploy's initial state equals, byte for byte in the ledger's own serialization, `replayDeployState(ledger, build, …)`: the pinned constructor's ledger for the named mandate's atoms K, the checkpoint's height, predecessor root and start cursor and the deployment's own target roots, exactly `build`'s circuits under their verifier keys, and a maintenance authority with no committee, threshold 1 and counter 0. The target roots are the one constructor input a checkpoint does not name; every other byte of the deploy state is compared, never a list of fields;
- the current state's maintenance counter is 0 and its threshold at least 1, and it holds the completed replay at the checkpoint's end cursor.

A maintenance update needs signatures from the committee meeting its threshold. With no committee and threshold 1 at deploy, no update can ever be signed, and a counter still at 0 shows none was applied, so the verifier keys are the pinned ones for the contract's whole life and every state after the deploy is a proven call of a pinned circuit. That is the condition the endorser relies on; it does not hold for a contract deployed with a committee or with threshold 0, and the endorser refuses those.

A rotation is a coordinated configuration change. Before rotating, verify each live mandate's chain under the outgoing schedule and pin its tip as an anchor in the new epoch; then pin the identical new schedule on every endorser and every verifier. The new roster continues an anchored mandate from exactly its anchored tip, and endorses the genesis of a mandate the new epoch does not anchor. A mandate left unanchored is closed, and its principal must issue a new mandate; the schedule records no closed mandates, so operators must not restart one under the same commitment.

The signer then records the whole endorsement digest at `<mandateCommitment>:<height>` through the endorser's `claim`, refusing when another digest is recorded there, and only then calls `sign`. Another root, the same root under other labels, and another deployment of the same checkpoint are each another digest, so after the first signature at a position the endorser signs only that identical request again. `claim` must be atomic and durable before it returns (an insert-if-absent in a transaction, or an exclusively created file per position) and must outlive key rotation, host moves and restores from backup: a lost record lets the key sign a fork.

The ledger exposes no transaction's network. The signer checks it with the ledger's own well-formedness check: the deploy transaction, against an empty ledger of the checkpoint's network with balancing, limits, signature and proof checks off and a block time just before its earliest intent expires, is refused when it was built for another network (`invalid network ID`). A real mainnet deploy that pays its fee in DUST passes this check against an empty mainnet ledger.

The operator (the guard runner) authorizes each checkpoint with `authorizeConductCheckpoint` from the conduct package, whose claim lets it sign at most one body per mandate and height. An operator that signs two bodies at one position, by losing its claim record or by misbehaving, can freeze its own chain there; that is visible as a missing checkpoint at that height, and no second chain can verify.

The signer reads no ledger itself and makes no network call. The integration must read the deploy transaction and the current state from finalized blocks of the checkpoint's `network` at its `contractAddress`, obtain the mandate from its issuer, and compile `build` from the pinned sources: `tests/conduct/replay-ledger9.ts`'s `loadKeyedReplay` checks a keyed build's ZKIR against `circuits/conduct/pins.json`, and the endorser pins its keys' digest. The generated contract's JavaScript, which `replayDeployState` runs, is not pinned by hash; an endorser trusts the build it compiled.

## Verification boundary

A verifier needs the endorsed chain from genesis and the verifier key set before relying on a proof. The quorum verifier in the conduct package covers endorsement bytes against a trusted roster supplied by its caller. Authenticating principal issuance, ledger finality, hardware evidence, independent observation, and linkage to a workflow trace are integrations still required.

The replay expects the next guard event to open directly from the prior rolling root. A general process trace may interleave other events, which the replay cannot step over, and a mandate's first guard event must open from the process-trace genesis root. The current profiles cover approved payment, spend-cap refusal and approved egress. Missing allowlist membership is unprovable with these profiles. A refused or unavailable proof supplies no evidence of a breach. Timestamps and spend are public. Spend represents guard authorizations and actual effects require executor receipts.

## Tests

`tests/conduct/replay-v1.test.ts` replays the fixture checkpoints; `checkpoint-chain.test.ts` deploys checkpoints at genesis and at a predecessor's end cursor and drives the split-checkpoint attack through the contract, the chain verifier and the endorser. `endorse-replay.test.ts` drives the endorser against real deploy transactions and contract states on Ledger 8 and Ledger 9, refusing before any claim an attacker's trust policy, an unauthorized or relabelled checkpoint, and a deploy transaction of another network; the honest chain signs; deploy states forged complete or past an approval, with other atoms, a restarted spend or a hidden approval, or differing from the pinned constructor's in one field (a ledger cell, the authority's counter, threshold or committee, an operation added, removed or re-keyed) are refused, and so are maintenance histories run on a local ledger (an unsigned key swap under threshold 0; a swap, restore and drop to no committee). `replay-mutants.test.ts` refuses, in the generated JS and in the compiled constraints with every JS assert stripped, a trace sequence, an action clock, a guard clock or a window that moves backwards, within a checkpoint and across one, a restarted guard sequence, and spend restated at zero after the predecessor's; and it kills every replay mutant in `circuits/conduct/mutants.json` (each order assert, and each start cursor field left at zero by the constructor) with the compiled unit as the control. `replay_clock_unordered` is mock-compiled: the unit's constraints refuse an action clock that runs backwards and the mutant's accept it. A discrimination run swaps the replay unit for it and must fail:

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
