# @fluxpointstudios/orynq-sdk-core

## 0.5.0

### Minor Changes

- 88965ad: New `/broker-wire` subpath: the contract between a credential broker and the
  transport frontends that own its sockets and pipes.

  `parsePeer(value)` accepts exactly one of two peer shapes and refuses any
  unknown or missing key: `{os: "linux", uid, gid, pidHint, cgroup}` and
  `{os: "windows", sid, logonLuid, tsSessionId, integrityRid, pidHint}`. uid,
  gid, tsSessionId and integrityRid are u32 numbers, pidHint a u32 number or
  null, cgroup an absolute cgroup v2 path of at most 4096 UTF-8 bytes, sid any
  SID as `ConvertSidToStringSidW` spells it (a decimal authority and 1 to 15
  decimal u32 sub-authorities, such as SYSTEM's `S-1-5-18`), and logonLuid a
  canonical decimal u64 string. `isAccountSid(value)` is the narrower check
  for configuration: a canonical user (`S-1-5-21-` plus four sub-authorities)
  or service (`S-1-5-80-` plus five) SID.
  `decodeOpenPayload(bytes)` reads an OPEN payload: the literal bytes `null`
  for a client the frontend could not identify, otherwise one peer as strict
  JSON. Refusals throw `BrokerWireError` naming the field, never quoting it.

  The subpath also carries the stdio mux a broker and its frontend speak,
  wire-identical to the shipped Windows sidecar: `u32 length | u8 kind |
u64 conn | payload`, big-endian, where length counts kind, conn and payload
  (9 to 9 + 16 MiB, so a full 16 MiB payload fits). Kinds: `MUX_READY` (conn
  0, no payload), `MUX_OPEN` (a peer or `null`), `MUX_FRAME` (1 byte to
  16 MiB) and `MUX_CLOSE` (no payload). `encodeMuxMessage` writes one;
  `MuxDecoder` reassembles them from arbitrary chunks, judges each header as
  its bytes arrive so a bad length, kind or kind rule is refused from the
  shortest prefix that shows it, and allocates a payload only as its bytes
  arrive. Refusals are `BrokerWireError` with codes `MUX_LENGTH`, `MUX_KIND`,
  `MUX_READY`, `MUX_FRAME` and `MUX_CLOSE`.

- 709a96c: `parseStrictJson(text, maxBytes)` moves from anchors-midnight into core (root
  and `/utils` entries) so every package decodes signed or hashed JSON the same
  way. Besides oversized text, invalid JSON and duplicate decoded keys (escaped
  spellings included), it now refuses lone surrogates, any value enclosed by
  more than 32 containers (the top-level value is enclosed by none), integers
  beyond ±2^53 and integers spelled with a fraction, exponent or minus zero.
  Nesting is judged before `JSON.parse` runs, so a deeply nested text is refused
  without being built and reports `JSON_DEPTH` even when it is also malformed.
  An optional third argument, `maxValues`, bounds the values a text may hold
  (every container, string, number and literal; keys do not count) in the same
  scan, so a wide text over it is refused unbuilt as `JSON_VALUES`. Both
  limits must be non-negative integers or `Infinity`; any other value, `NaN`
  included, throws `TypeError` instead of bounding nothing.
  Refusals throw `StrictJsonError` with a `code` and a fixed message that never
  quotes the input.

  anchors-midnight parses known-authors policy text with it, so a policy that
  spells an integer as `100.0` or `1e0`, carries a lone surrogate or encloses a
  value in more than 32 containers is refused, and an unparsable document now
  reports `Document is not valid JSON`.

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

## 0.4.0

### Minor Changes

- 14bb540: `verifyMerkleProof(leaf, proof, root, leafCount)` requires the tree's leaf count
  from an authenticated source and the leaf's `index`, which
  `merkleInclusionProof` now returns in the proof. The siblings must follow
  exactly the path for that index in a tree of that many leaves, so the root or an
  internal node no longer passes as a leaf, except the root of a one-leaf tree.
  Every hash must be lowercase SHA-256 hex, with or without `0x`, and malformed
  input returns false instead of throwing. anchors-materios re-exports both
  functions.

## 0.3.2

### Patch Changes

- ffa932e: Require Cardano checkpoint wallet pins to name an encoding and inclusive absolute-slot window. Export bounded reviewed historical pins; bare addresses and records outside their windows are refused. Detect repeated Koios pagination, distinguish the checkpoint commitment genesis in diagnostics, and rebuild historical dcbor certificates using their explicit supported certificate domain.

  Correct checkpoint smoke documentation: label 8746 stores root, manifest, range and an integer leaf count, while receipt membership proofs are off chain. Cardano checkpoint probes default to mainnet. Keep source-trust and confirmation-depth assumptions explicit.

## 0.3.1

### Changes

- Share receipt checkpoint primitives between the SDK and hosted anchoring through the `checkpoint` subpath: strict SCALE receipt decoding, certificate format detection, deterministic census batches, shape-bound Merkle paths and bounded member snapshots.
- Share deterministic batch-set commitments for finalized Midnight receipt batches.
