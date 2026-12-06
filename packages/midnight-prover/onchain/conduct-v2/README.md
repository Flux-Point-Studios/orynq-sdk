# Conduct checkpoint replay v2

The experimental Compact contract of the conduct replay generation `orynq:conduct-replay:v2`. It replays one checkpoint of a v2 mandate's guard run: `orynq.conduct.guard.v2` events, each proved by its `steps2` class in replay form, after the opening of the mandate the checkpoint names. The sealed `schema` is `orynq:conduct-replay:v2`; a v1 replay (`../conduct-v1`) is unchanged and still verifies.

## What a deployment seals

The constructor takes the mandate's C2 (`identity`), the checkpoint's `height` and `predecessor` root, its start cursor and the head of its target chain, and seals each. The cursor (`ReplayCursor2`) is the trace's rolling root, the next guard log sequence, the least trace sequence the next event may carry, and `state`: the run's salted commitment to the spend window, the window spend and the last action and guard clocks, which stay private. A checkpoint that commits no target is refused at construction.

The targets are committed by a hash chain: link n is 32 zero bytes, link i is SHA-256 of `orynq:conduct:replay-targets:v2` zero-padded to 32 bytes, target i and link i + 1, and the constructor seals link 0. Each step states the link after its own target (`rest`), and the contract holds the chain's remaining link, so a checkpoint commits any number of targets at the cost of one hash per step. The step whose `rest` is the zero link completes the checkpoint.

## Capacity: why a target chain and not caller authorization

Any party may call a replay circuit. What keeps a third party from completing a checkpoint with steps it made up, and so wedging the honest operator's deployment, is that every step must reach the next target the deployment sealed. The v1 replay pinned three roots. This generation keeps that property for any number of targets by sealing their chain's head instead.

Caller authorization through `ownPublicKey()` cannot refuse a third party. compactc 0.31.1 compiles `ownPublicKey()` into a private transcript output, a `private_input` of the circuit's ZKIR, so a prover supplies any key, the sealed one included. A comparison with it binds no caller. A secret-key witness could, but every relay or runner submitting the operator's proofs would then hold the operator's key. With the target chain any relay can submit the honest proofs and none can submit others.

## The mandate opening

`m2_step` opens the v2 mandate's bytes: its v1 CBOR in the `m_step` class and its two v2 allowlist roots. It discloses C2 = SHA-256(`orynq:conduct:mandate:v2|` ‖ v1 CBOR ‖ both v2 roots) and K2, the v2 atoms commitment, computed in the circuit from the same bytes: the asset as its domain-separated v2 digest, never the v1 asset hash, and the two v2 roots. It applies the v1 opening's value rules and requires each v2 root to be zero exactly when its v1 root is. The contract accepts the opening only under the C2 it sealed and stores K2. Every step's K2 must equal it, so each step's verdict used the atoms of the mandate whose identity the checkpoint names. The replay anchors on C2, never on C: two v2 mandates may share C and differ in their v2 roots, and only C2 tells them apart. Until the opening, the stored K2 is zero, which no step's K2 (a SHA-256 output) equals.

## What a step checks

A step class proves its event's opening, action digest, membership, window and verdict, the opening of its `stateIn` and the `stateOut` it advances to (see `circuits/conduct/README.md`). The replay then requires:

- its K2 is the opened mandate's;
- its guard sequence is the next one, so the log continues without a gap, a restart or a repeat, and the first event of a checkpoint is at the guard log head the start cursor names;
- its previous rolling root, as lowercase hex, is the replay's latest root, and its trace sequence does not fall below the floor;
- its rolling root is the next target of the sealed chain;
- its `stateIn` is the replay's current state, the previous step's `stateOut` (at the first step, the start cursor's), so the states form one linear chain and no two steps fork from one state;
- at the first step of a chain (height 0), its opened state is the zero state (window 0, no spend, zero clocks). The salt stays private;
- its guard clock is no later than its public `clockBound`, and the block time is no earlier than that bound (`blockTimeGte`, a ledger query in the transcript). The guard clock stays private; the bound shows only that the action came before it.

Then it stores `stateOut`, the rolling root, the remaining link and the next sequences, each successor cast to `Uint<64>`. A guard sequence of 2^64 − 1 therefore has no successor and is refused, never wrapped.

## Chain time

compactc 0.31.1 has block-time comparisons (`blockTimeLt`, `blockTimeGte` and their kin in the standard library). Each one compiles to a ledger query in the public transcript, which the ledger checks against the block it runs in. A proof made at a block time that has passed the bound is refused by a ledger whose block time has not. A run whose own block time has not passed it is refused by its circuit's constraints.

## Checkpoint chain

`ConductCheckpointV2` in the conduct package names the generation, the mandate's C2 and v2 cursors. A checkpoint starts at its predecessor's end cursor, or after a process restart at a new dedicated trace (the process-trace genesis root, trace sequence 0) with the guard sequence and the state carried over exactly. At height 0 it starts at the genesis root and guard and trace sequence 0, and the contract requires its first step to open the zero state.

## Endorsing

`endorseReplayCheckpoint` dispatches by the checkpoint's generation. A v2 checkpoint is endorsed only by an endorser that pins a v2 build (`verifierKeysDigestV2`) whose keys digest the build's and the checkpoint's verifier keys digest both equal; the v1 pin is never consulted for it. Its mandate is the v2 mandate whose C2 the checkpoint names; its deploy state must equal, byte for byte, what the pinned v2 constructor deploys for that C2, the checkpoint's height, predecessor and start cursor and the sealed target chain head; and its current state must hold the completed replay at the checkpoint's end cursor with the mandate's own K2. A v1 checkpoint is endorsed as before.

## Typed outcomes

`stepOutcomeV2` (exported from `./conduct-replay`) gives each traced v2 guard event one of:

- `proved`: an allowed action, its step call ready to prove;
- `deny(code)`: a denial with code 1, 2, 3, 4 or 6, its step call ready to prove;
- `unprovable(non-membership)`: a denial 5 or 7, which no membership path can show;
- `unavailable`: no compiled class holds the event, or its guard clock is later than the bound.

`replayStepV2` runs a provable outcome's call against the replay at a block time and adds `unavailable` for a stale chain time (`chain-time`) and for any other refusal of the replay (`refused`), such as a step that does not continue the checkpoint or a guard sequence with no successor. Neither `unprovable` nor `unavailable` is evidence of a breach.

The run's salt comes from the platform CSPRNG (`newReplaySalt`); `genesisCheckpointV2` and `genesisCursorV2` start a mandate's chain at the zero state under it.

## Tests

`tests/conduct/replay-v2.test.ts` judges every case of `tests/conduct/replay2.ts` in the generated JS and in the compiled constraints with every JS assert stripped, and replays every wholly provable fixture chain, which together use all nine v2 step classes. It checks that the opening seals the mandate's K2 under its C2, and that a ledger whose block time has not passed a step's bound refuses that step's transcript. It types an outcome for every fixture event and every refusal class, checks salts, and drives the endorser's dispatch. `replay2-mutants.test.ts` kills every registered `replay2` mutant: in JS, in ZKIR for every mutant of a state circuit (the mutant's own constraints accepting the call the unit's refuse), at construction, or at an endorser. It also requires a mutant over every check of `state.compact`. `replay2-src-mutants.test.ts` kills the mutants of the outcome mapping, the salt source, the generation dispatch and the endorser's mandate identity.
