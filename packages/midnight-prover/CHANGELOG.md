# @fluxpointstudios/poi-sdk-midnight-prover

## 0.5.0

### Minor Changes

- 1f17223: Depend on ledger 8 as `@midnightntwrk/ledger-v8` 8.1.3 instead of
  `@midnight-ntwrk/ledger-v8`, the scope Midnight's wallet-sdk 2.0.0 depends on,
  so that one ledger 8 module serves the anchors packages and the wallet. The
  published package is the same code as `@midnight-ntwrk/ledger-v8` 8.1.3: the
  two tarballs differ only in the `name` field of `package.json`.

  This breaks consumers that pass ledger 8 objects in. Both packages take and
  return ledger 8 objects: contract states, transactions, operations and
  parameters. For example, midnight-prover's `buildProofCall`, the on-chain
  proof builders and `post` take them, as do anchors-midnight's
  `unprovenRegistryCall` and `registryState`. An object made by the other scope's
  module is a different class, so it is refused (for example, "expected
  instance of ContractOperation"). Consumers must import ledger 8 from
  `@midnightntwrk/ledger-v8` 8.1.3.

  The ZKIR prover devDependency and dependency move to `@midnightntwrk/zkir-v2`
  2.2.0, the version wallet-sdk 2.0.0 pins.

### Patch Changes

- 8e0589e: Add experimental conduct checkpoint chains with Ed25519 quorum endorsements and a Compact replay profile for synthetic conduct checkpoints. A mandate's checkpoints form one chain: each binds its height, predecessor root and start and end replay cursors, the first starts at a fixed genesis cursor and every later one at its predecessor's end, so spend carries across checkpoints. Endorsements bind the chain position, the context and the quorum policy, whose threshold must exceed half the roster; verification counts distinct valid roster signatures. A chain is verified under a trust schedule (`[{ trust, mandates, ended }]`: roster eras in rotation order, the last current, each serving its own mandates and naming each one's operator key, each ended era pinning every mandate's tip as `{ height, chainDigest }` or `null`; no policy and no mandate in two epochs), under the policy of the one epoch serving its mandate. A mandate never outlives its roster: endorsers sign only for the current epoch's mandates, so a rotation ends the outgoing epoch's mandates, whose history verifies under their own epoch only as exactly the pinned chain (`conductChainDigest` over every body), so a retired roster can neither extend, fork nor replace it. Operator keys are checked as curve points only where used. `verifyConductCheckpoint` verifies one link under the same schedule, and only for a mandate of its current epoch. Every public function copies its arguments once at the entry (`snapshotConductCheckpoint`, `snapshotConductTrust`, `snapshotConductTrustSchedule`, `snapshotConductLink`, mandates re-decoded from their own encoding) and reads only the copies, refusing a missing or extra field. Each checkpoint is authorized by its mandate's operator: `authorizeConductCheckpoint` refuses an operator key that is no curve point before recording anything, then signs the checkpoint's body digest (every field but the endorsements) and records one body per mandate and height. `endorseReplayCheckpoint`, exported from `@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay`, copies every argument once at the entry and signs only for a mandate of the current epoch of the endorser's pinned trust schedule, under that epoch's policy and with its operator key for the mandate, when the finalized deploy transaction is of the checkpoint's network and its initial state equals byte for byte what the pinned constructor deploys for the checkpoint (the deploy transaction and the current state each read with the ledger its own header tag names) (`replayDeployState`, with a maintenance authority that can sign nothing), the current state holds the completed replay at the checkpoint's end with no maintenance update applied, the predecessor carries a quorum under the current policy, and the mandate and pinned verifier keys match; it records the checkpoint's body digest per mandate and height before it signs, and re-signs only that body. An operator that signs two bodies at one position can stall its own chain there. The replay deploys from a start cursor and carries prior spend between payment approvals, refusals, and egress in a bounded ledger checkpoint. Production checkpoint issuance, observation, and network integration are separate.
- ebb19e3: Prototype conduct circuits ship as Compact sources under `circuits/conduct`,
  with `scripts/compile-conduct.mjs`, which rebuilds them from the published
  files and checks their pins. They hold the conduct verdict, and openings in
  exact-length classes of process-trace guard events, generated from one
  guard-event template, and of conduct mandate CBOR in the codec's layout, both
  emitted through `scripts/conduct/template.mjs`.
  Their tests ship under `tests/conduct` and run inside the workspace, which
  holds the conduct fixtures they read, through `vitest.conduct.config.mts`. The
  package entry does not export the circuits. They are undeployed and their ABI
  is unfrozen. The new `build:conduct` script compiles them and requires the
  committed generated circuits and pins to reproduce.
  `circuits/conduct/reference` holds PoAC's archived verdict core, which ships
  only as the tests' explicit-time oracle and is never deployed.
- 17af654: The repository's conduct measurement tool, `bench/conduct/measure.mjs`, which
  the package does not ship, keys and proves circuits up to k=17. It still
  refuses a circuit whose parameters are absent, any k above 17, an `--out`
  inside the repository, a parameter source that could download and a parameter
  file that differs from the installer's pin, and it records the reason each
  circuit it leaves out is unmeasured.

  `circuits/conduct/README.md` records the first keys and natively verified
  proofs of `check_verdict` (k=10), `m_step` (k=15), the bench circuit
  `b_allowlist_d4` (k=15) and the nine step circuits at k=17 (`st_pa`, `st_pd1`
  to `st_pd4`, `st_ea`, `st_ed1`, `st_ed2` and `st_ed6`), each on a synthetic
  in-class witness: three proofs verified, and four bit flips and a zeroed proof
  refused. The sizes and timings are evidence of one host, not pins, and no key
  or proof ships. `st_pa_max_d8` (k=18) and every other circuit at k=18 or 19
  still have no key or proof. A verified proof shows that the proof system
  accepts the statement for that witness; the circuits stay undeployed
  prototypes without a frozen ABI, and every assumption and non-claim the README
  lists stands, among them the stated prior spend, chain continuity, the
  authenticity of inputs and roots, and any cumulative claim.

- f893eec: The prototype conduct circuits' mutant registry (`circuits/conduct/mutants.json`,
  shipped with the tests under `tests/conduct`) gains
  `r8_rewire_kind_mode_conditions`, which swaps the conditions of the action-kind
  and egress-mode asserts, under a new refusal-only category: the compiled
  constraints must find no differing case in a stratified sample. `pins.json`
  carries the new hash of `mutants.json`. The circuits and their pinned ZKIR are
  unchanged.
- eb9cdd7: The prototype conduct circuits under `circuits/conduct` gain a `steps` unit:
  `steps.generated.compact`, generated like the openings from the guard-event
  template and `classes.json`, holds one `st_*` circuit per step class. For one
  guard event a step circuit ties the decision the guard recorded to the conduct
  verdict over the event's own opened action, the mandate atoms under the
  commitment K it discloses, an allowlist path computed in the circuit and a
  stated prior spend, with the action digest recomputed from the action bytes.
  A denial for a party on no list has no class and is refused, never proven.
  `gadgets.compact` gains the path, window and byte-hex gadgets the steps read;
  the opening circuits' pinned ZKIR is unchanged. `scripts/compile-conduct.mjs`
  builds and pins the new unit, and `scripts/conduct/bench.mjs` writes the
  measurement circuits of the repository's `bench/conduct`, which the package
  does not ship. The circuits stay undeployed, unexported from the package entry
  and without a frozen ABI. No key or proof of a step circuit ships. A step
  leaves five things assumed: the stated prior spend, chain continuity, the
  authenticity of any root, that K is a mandate's (which rests on a separately
  verified mandate opening that discloses the same K), and that the allowlist
  fits the class's depth and the event a compiled class.
- 0b7a82b: The conduct replay deploys and proves under ledger 9: a ledger 9 rehearsal
  deploys the keyed replay build, applies its steps with real k=17 proofs on a
  local ledger 9 state and refuses a replayed call.
- 2f9aff4: Verifiers read their input once and fail closed on more malformed input.

  core: `verifyMerkleProof()` copies the proof's index and siblings as it
  validates them and walks the copy, so a getter or proxy cannot be validated as
  one index or path and walked as another.

  process-trace: `addEvent()` copies its event when it is called, so the event
  recorded is the one passed, whatever the caller does with the object while
  earlier appends finish; an event holding a circular reference is refused. A
  run's append queue is kept on the run under a `Symbol.for()` key (a
  non-enumerable property), so the ESM and CJS builds loaded into one process
  append to a run one at a time instead of interleaving sequence numbers.
  `verifyRollingHash()` resolves to `false` instead of throwing for events that
  are not an array, a sparse array, an event that cannot be hashed (a cycle, a
  bigint) and an expected hash that is not a string. `buildSpanMerkleTree()`
  takes an optional `{ afterItems }` callback, awaited after each span and tree
  node, with which a caller can yield to the event loop; the tree is unchanged.

  anchors-cardano: `verifyAnchor` with `fetchBundle` yields to the event loop
  every 2,048 events, spans and Merkle nodes while it recomputes a fetched
  bundle. A document at the 8 MiB cap still costs on the order of 10 to 20 s of
  CPU time (about 300,000 empty spans or 600,000 bare events), but timers, I/O
  and other requests are now served meanwhile; the JSON parse, the ID uniqueness
  check, sorting and the root hash remain uninterrupted stretches of up to about
  a second each. Lower `maxBundleBytes` or verify in a worker where that matters.

  midnight-prover: `SelectiveDisclosureProver.verifyDisclosure()` reads the
  proof's public inputs, bytes and disclosed data once at entry and uses those
  values for the proof ID, the Merkle root comparison and the Merkle path, so a
  proof whose public inputs change between reads cannot pass the
  `expectedMerkleRoot` comparison with one root and be verified against another.
  A proof whose `disclosedSpan` or `disclosedEvents` is `null` now yields an
  invalid result instead of a rejected promise.

- Updated dependencies [1f17223]
- Updated dependencies [2dc979e]
- Updated dependencies [4c31e6a]
- Updated dependencies [f0506aa]
- Updated dependencies [08dad6a]
- Updated dependencies [5b3e59e]
- Updated dependencies [88965ad]
- Updated dependencies [8e0589e]
- Updated dependencies [1f17223]
- Updated dependencies [709a96c]
- Updated dependencies [2f9aff4]
  - @fluxpointstudios/orynq-sdk-anchors-midnight@0.5.0
  - @fluxpointstudios/orynq-sdk-core@0.5.0
  - @fluxpointstudios/orynq-sdk-conduct@0.1.1
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.1
  - @fluxpointstudios/orynq-sdk-anchors-cardano@0.5.2
  - @fluxpointstudios/orynq-sdk-attestor@0.2.1

## 0.4.0

### Minor Changes

- 14bb540: `SelectiveDisclosureProver.verifyProof` returns true only for a full disclosure
  whose span and events hash to the public span hash, or a membership proof that
  discloses no data. A proof made with `includeEventData: false` or
  `includeSpanData: false` never verifies, even with authenticated leaves: nothing
  binds its disclosed data, so `verifyDisclosure` reports `unbound: true`, names
  the authenticated span its Merkle path proves and returns none of that data.
  Read disclosed data from `verifyDisclosure`'s result, never from
  `proof.disclosedSpan` or `proof.disclosedEvents`.

  `verifyDisclosure` and `verifyProof` take the anchored tree's Merkle root as
  `expectedMerkleRoot`, which the proof's public Merkle root must equal, and
  refuse `leafHashes` or `leafCount` without it, so a full disclosure from another
  tree of the same depth no longer passes as bound to the caller's tree. Only the
  options' own properties count.

- 390169a: `verifyMerkleProof`, `verifySpanInclusion` and `computeSpanHash` are now the
  process-trace implementations: span inclusion recomputes every event hash, and
  a Merkle proof must use the leaf index its path encodes.
  `generateMerkleInclusionProof` builds its proof with process-trace.

  The simulation `SelectiveDisclosureProver` gains
  `verifyDisclosure(proof, options)`, which verifies the Merkle path in the proof
  bytes and reports what the proof binds; `verifyProof` takes the same options
  and returns its `valid`. A full disclosure must hash to the public span hash,
  and the result holds its span and events as committed. A proof made with
  `includeEventData: false` or `includeSpanData: false` discloses data nothing
  binds, so it is reported `unbound` instead of passing on unchecked data.
  `DefaultMidnightProver.verify` returns the reason in `errors`.

### Patch Changes

- Updated dependencies [390169a]
- Updated dependencies [14bb540]
- Updated dependencies [ab2e261]
- Updated dependencies [14bb540]
- Updated dependencies [14bb540]
- Updated dependencies [ab2e261]
  - @fluxpointstudios/orynq-sdk-anchors-cardano@0.5.1
  - @fluxpointstudios/orynq-sdk-attestor@0.2.0
  - @fluxpointstudios/orynq-sdk-core@0.4.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.0
  - @fluxpointstudios/orynq-sdk-anchors-midnight@0.4.1

## 0.3.0

### Minor Changes

- f0422aa: Add an immutable proof-presentation contract with current-state gas estimates, bounded transcript-refusal retries (JSON-RPC 1010/custom 104, including gas exhaustion) and headroom for concurrent insertions, local proving and wallet-supplied submission, and verification of its exact deployment and calls through authenticated execution and GRANDPA finality. Export the shared finalized-transaction verifier and identify the legacy ProofPublisher as a simulator. Preprod deployment and both circuits are rehearsed; the immutable mainnet deployment and both synthetic presentations were recorded on 2026-10-27 with independent fresh-consumer consensus-verified verdicts. Export the shared typed/legacy node-refusal decoder and retain numeric refusal codes in redacted source errors. Bind posted-proof trust roots to an allowlisted network genesis and both transactions’ encoded network ids and reject malformed private digests with value-free errors.
- 880a99d: Distinguish unavailable or misconfigured native verification from completed invalid-proof verdicts with `NativeVerifierConfigurationError`, including CLI exit 2. Remove the unused caller verification clock from newly generated envelopes and native requests; the proved deadline and verifier's own clock remain authoritative. Update the native binary together with this SDK release.

  Enforce reviewed verifier-key and initial-state SHA-256 pins during circuit compilation and release packing, and compile official circuit identities into the native verifier. Update the native rustls dependency and gate native CI with an explicit advisory policy.

- 00d99e4: Export the frozen PROOF_DEPLOYMENTS catalog with the FPS mainnet and preprod proof-contract addresses, deployment transaction hashes and block hints, code hashes and initial-state digests. Record the 2026-10-27 mainnet deployment and both independently consensus-verified synthetic presentations, and show the catalog in the posting and fresh-install verification examples.

### Patch Changes

- a8372ea: Keep posted-proof expectations and trusted finality checkpoints fixed throughout asynchronous verification, so caller mutations cannot relabel a verified transaction or change its deployment and trust configuration.
- 366b819: Capture the proof posting network, contract, wallet, statement and owned witness before asynchronous reads so caller mutation cannot redirect the post or bypass witness validation.
- Updated dependencies [3e5a8ba]
- Updated dependencies [b7caae1]
- Updated dependencies [ffa932e]
- Updated dependencies [a8372ea]
- Updated dependencies [d4880f0]
- Updated dependencies [2556602]
- Updated dependencies [8ab961d]
- Updated dependencies [f0422aa]
- Updated dependencies [54d8bd9]
- Updated dependencies [dc99b03]
- Updated dependencies [95e1f75]
- Updated dependencies [4448fd9]
  - @fluxpointstudios/orynq-sdk-anchors-midnight@0.4.0
  - @fluxpointstudios/orynq-sdk-anchors-cardano@0.5.0
  - @fluxpointstudios/orynq-sdk-core@0.3.2
  - @fluxpointstudios/orynq-sdk-attestor@0.1.1
  - @fluxpointstudios/orynq-sdk-process-trace@0.3.1

## 0.2.0

### Minor Changes

- 4933586: Add genuine Compact capability and rolling-digest proofs with a pinned native ledger verifier. Each proof carries a proved deadline at most one hour ahead, which a rewritten transaction TTL cannot extend. Verification binds public outputs to the expected statement and refuses untrusted keys, altered ledger parameters, malformed transactions and simulations. Existing mock APIs require explicit simulation mode and cannot provide production proof or publication claims.

  Require an MCP SDK version containing the OAuth credential handling fix.

## 0.1.2

### Patch Changes

- Updated dependencies [a918a40]
  - @fluxpointstudios/orynq-sdk-anchors-cardano@0.4.0

## 0.1.1

### Patch Changes

- Updated dependencies [48f2049]
- Updated dependencies [48f2049]
- Updated dependencies [48f2049]
- Updated dependencies [2efef73]
- Updated dependencies [48f2049]
  - @fluxpointstudios/orynq-sdk-anchors-cardano@0.3.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.3.0

## 0.1.0

### Minor Changes

- 79dea4d: feat: Add Midnight proof publication and cross-chain linking

  Complete implementation of the midnight-prover package for ZK proof generation:

  - **ProofPublisher**: Submit proofs to Midnight network

    - Resilient publication with retry logic and exponential backoff
    - Status monitoring for submitted proofs
    - Confirmation waiting with configurable timeout
    - Mock implementation for testing (real Midnight integration TBD)

  - **CardanoAnchorLinker**: Cross-chain linking between Midnight and Cardano

    - Create bidirectional links between ZK proofs and Cardano anchors
    - Cryptographic commitment generation for link verification
    - Link verification against both chains
    - Link caching and lookup by proof ID or Cardano anchor

  - **ProofServerClient**: Midnight proof server communication

    - Connection management with authentication support
    - Proof submission with witness and public inputs
    - Circuit information queries
    - Mock implementation for testing

  - **DefaultMidnightProver**: Complete MidnightProver interface implementation

    - Coordinates all proof types (hash-chain, policy, disclosure)
    - Manages connection lifecycle
    - Handles proof publication and verification
    - Registered as default in proverRegistry

  - **Full Test Coverage**:
    - ProofPublisher tests for publication lifecycle
    - CardanoAnchorLinker tests for cross-chain linking
    - ProofServerClient tests for server communication
    - Integration tests for full proof flow
