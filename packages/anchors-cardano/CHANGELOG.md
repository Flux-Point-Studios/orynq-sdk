# @fluxpointstudios/orynq-sdk-anchors-cardano

## 0.5.2

### Patch Changes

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

- Updated dependencies [88965ad]
- Updated dependencies [709a96c]
- Updated dependencies [2f9aff4]
  - @fluxpointstudios/orynq-sdk-core@0.5.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.1

## 0.5.1

### Patch Changes

- 390169a: `verifyAnchor` with `fetchBundle` returns each fetched event and span exactly
  as its hash commits to it, without span fields outside the hashed header or
  null-valued keys, and rejects a fetched bundle that repeats a span or event ID,
  in which one ID would name different committed data.
- 14bb540: `verifyAnchor` with `fetchBundle` recomputes a fetched bundle in linear time:
  it hashes each event once and finds each span's events by ID in a map instead of
  scanning every event, so a document at the 8 MiB cap verifies in 10 to 20 seconds
  instead of minutes.
- Updated dependencies [14bb540]
- Updated dependencies [14bb540]
- Updated dependencies [ab2e261]
  - @fluxpointstudios/orynq-sdk-core@0.4.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.0

## 0.5.0

### Minor Changes

- ffa932e: Require Cardano checkpoint wallet pins to name an encoding and inclusive absolute-slot window. Export bounded reviewed historical pins; bare addresses and records outside their windows are refused. Detect repeated Koios pagination, distinguish the checkpoint commitment genesis in diagnostics, and rebuild historical dcbor certificates using their explicit supported certificate domain.

  Correct checkpoint smoke documentation: label 8746 stores root, manifest, range and an integer leaf count, while receipt membership proofs are off chain. Cardano checkpoint probes default to mainnet. Keep source-trust and confirmation-depth assumptions explicit.

- d4880f0: Verify a Materios receipt's checkpoint anchor on Cardano end to end with `verifyMateriosCheckpointAnchor`: it recomputes the receipt's leaf (from its cert hash or the receipt fields that rebuild the Cert), the root through the count-bound `rootFromPath`, the daemon's manifest hash and the anchor id, then requires a label 8746 record carrying them in a tx in a block, funded only by pinned anchor wallets and at least 15 confirmations deep (configurable; 2160 for a stronger finality margin under Cardano consensus assumptions). It finds the tx by hash or by scanning the pinned wallets from a Cardano height, and names the check that refused. It does not compare the record's `chain` field, a label that genuine anchors of two windows set to another chain than the genesis their leaves and manifest commit to; the README lists both. `decodeMateriosAnchorRecord` reads the record in both encodings on mainnet, the detailed-schema map the live anchor worker writes and the flat record a Lucid-based worker wrote until 2026-06-29, and refuses mixed encodings and any other `p`/`v`. `createKoiosCheckpointSource` reads the chain through Koios, and `KoiosConfig.baseUrl` points it, and `createKoiosProvider`, at any Koios-compatible API.

  The existing `createKoiosProvider` tip reader now requires Koios v1 `block_height` rather than `block_no`. This repairs numeric confirmations and makes fresh label-2222 anchors correctly produce low-confirmation warnings (including MCP output); a nonconforming endpoint that supplies only `block_no` now fails explicitly.

### Patch Changes

- b7caae1: Classify structured Ogmios submission refusals by numeric code before legacy prose. Malformed transactions fail immediately; spent/unknown inputs never count as duplicate acceptance, which still requires exact-hash chain confirmation.
- Updated dependencies [ffa932e]
  - @fluxpointstudios/orynq-sdk-core@0.3.2
  - @fluxpointstudios/orynq-sdk-process-trace@0.3.1

## 0.4.0

### Minor Changes

- a918a40: Add `createChainedSubmitQueue`, which lets one wallet submit transactions back
  to back without waiting for each to land. Indexers such as Blockfrost report
  only block-confirmed UTxOs, so concurrent builders all select the same inputs
  and the node rejects all but one ("All inputs are spent"). The queue runs one
  build at a time, hands each build the wallet UTxOs the previous transaction
  left, waits for its last transaction to land before reading the wallet from
  the provider again, and caps how long a chain grows. It coalesces duplicate
  keys onto one submission and rejects new keys with `SubmitQueueFullError`
  once `maxPending` are waiting.

  It is library-agnostic: the caller's build function receives the UTxOs to
  spend (or `undefined` to read the wallet) and returns the signed transaction
  as a `ChainedTx`: its hash, the wallet's UTxOs after it, and a `submit`
  function the queue calls. `awaitConfirmation` waits for a transaction to land,
  and `isOnChain` looks one up without waiting. A key is remembered for
  `dedupeTtlMs` only once its own transaction is seen on chain: when one
  transaction of a chain lands, the queue looks up the others, because a wallet
  with several UTxOs builds parallel lineages and one landed transaction does
  not vouch for the rest. A chain that never lands is forgotten, so its keys
  submit again. A `submit` that rejects with `SubmitRefusedError`, because the
  node refused the transaction, fails that submission at once, and the queue
  keeps chaining on the UTxOs it would have spent. A submit that fails without
  saying whether the node took the transaction (a timeout, a 5xx, an unreadable
  reply) is checked on chain before it is failed, and answered with its hash if
  it landed. `isSpentInputError` recognises the spent/unknown-input rejections
  of cardano-node, Blockfrost, Ogmios and the lucid-evolution Emulator.

## 0.3.0

### Minor Changes

- 48f2049: Make durable off-chain trace storage a first-class concern (#61).

  `@fluxpointstudios/orynq-sdk-storage-adapters`:

  - `pinTraceFor(manifest, { adapters, redundancy })` — pin a manifest + chunk
    artifacts to multiple backends in parallel with an `all`/`any`/`quorum` policy,
    returning every backend's `StorageRef`.
  - `createS3WormAdapter({ bucket, region, retentionYears })` + S3 `objectLock` config
    — AWS Object Lock (WORM) retention for regulatory-grade durability.

  `@fluxpointstudios/orynq-sdk-anchors-cardano`:

  - Optional `storageRefs[]` on `AnchorEntry` (carried in label-2222 metadata,
    built/validated/parsed) so a trace is self-locating from its txHash.
  - `verifyAnchor(provider, txHash, root, { fetchBundle: true })` auto-fetches the
    bundle from the anchor's storage refs (ipfs/ar/https gateways) and attaches it as
    `result.bundle`, with a rootHash integrity check.

  Both are backward compatible — all new fields/options are optional. See
  `docs/durable-storage.md` for the cost-per-year comparison and the retention-bond
  pattern for IPFS pinning.

### Patch Changes

- Updated dependencies [48f2049]
- Updated dependencies [48f2049]
- Updated dependencies [2efef73]
- Updated dependencies [48f2049]
  - @fluxpointstudios/orynq-sdk-process-trace@0.3.0
