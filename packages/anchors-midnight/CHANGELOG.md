# @fluxpointstudios/orynq-sdk-anchors-midnight

## 0.5.0

### Minor Changes

- 1f17223: `midnightSource`'s indexer reads its block at a given height (`blockAt`), or
  null where it holds none. It refuses an answer for another height and a hash
  that is not 32 bytes of lowercase hex.
- 2dc979e: Read Midnight mainnet across the Ledger 9 runtime upgrade. Block 3346138 carries
  `set_code`; 3346139 is the first block runtime 2001100 executes.

  - Execution verification selects the executing runtime from the parent state:
    its `:pending_code` when present, its `:code` otherwise, both from one
    strict-extension read proof. The absence of `:pending_code` must be proven by
    the nodes on its path; a witness that leaves that path is refused. Events
    decode under the SHA256-pinned metadata of runtime 1000300 or 2001100, chosen
    by the executing code hash. Any other code hash is refused.
  - `provedEntry` returns a storage value or `null` when the proof shows no value
    at the key.
  - Transactions and contract states are read with the ledger their header tag
    names: `transaction[v9]` and `contract-state[v6]` with ledger 8,
    `transaction[v12]` and `contract-state[v8]` with ledger 9
    (`@midnightntwrk/ledger-v9` 1.0.0). Any other tag is refused.
    `registryVerifierKeysIn` reads the registry's verifier key hashes from either
    state, and the verifier checks indexer and node states through it.
  - `KNOWN_RUNTIME_SPEC_VERSIONS` is `[1000300, 2001100]`.
  - Breaking: `RegistryInfo.runtimeSpecVersion` is replaced by `runtimes`, a list of
    `{ specVersion, fromHeight, toHeight }` spans that run contiguously from the
    deploy height and end with one open span. Generation 1 on mainnet runs 1000300
    for 3113819 through 3346138 and 2001100 from 3346139. `registryRuntimeAllows`
    checks a block's runtime against its height, and an anchor in a block outside
    its generation's spans is invalid.

- 4c31e6a: Build and settle registry anchors on Midnight after the Ledger 9 upgrade.

  - `unprovenRegistryCall` builds against the state it is given with that state's
    ledger. Against the `contract-state[v8]` a ledger 9 network holds for the
    immutable ledger 8 registry, it builds a ledger 9 `transaction[v12]` carrying
    the ledger 8 circuit's call, partitioned with the chain's ledger 9 parameters,
    which it requires as `parameters`. Its circuit outputs, transcript partition
    and transaction shape match midnight-js 5's retained ledger 8 call path for
    every registry circuit. Against a ledger 8 state it builds a ledger 8
    `transaction[v9]` as before.
  - `midnightSource`'s indexer reads the head block's ledger parameters
    (`ledgerParameters`), and `ledgerParametersIn` reads them with the ledger their
    header names.
  - `decodeTransaction` reads final bytes with the ledger their header names.
    `runtimeLedger` names the ledger a runtime executes (1000300: ledger 8,
    2001100: ledger 9), and `assertTransactionRuntime` refuses a transaction outside
    it. Ledger 8 bytes relabelled `transaction[v12]` decode under ledger 9 as a
    different transaction, so the header alone does not place bytes in an era.
  - `verifyMidnightAnchor` adds the `transaction-ledger` check: the anchor's
    transaction must be of the ledger its block's runtime executes.
  - `verifyFinalizedTransaction` reads `transaction[v12]`, refuses a transaction
    outside its executing runtime's ledger, and returns `runtimeSpecVersion`.
  - The journal reads final bytes of either ledger, and a journal scan refuses a
    block carrying a transaction its runtime's ledger does not read.
  - `registryState` returns the immutable registry's state from either ledger's
    bytes; `registryRuntimeAllows` is exported.

- f0506aa: `oneamEndpoints(network, sessionFile)` points `midnightSource` at 1AM's Midnight
  node and indexer (`api.1am.xyz`, `api-preprod.1am.xyz`), with a wallet session
  read from an owner-only file holding exactly
  `{"format":"orynq-oneam-read-session/v1","token":"<uuid>"}` and sent only as the
  `X-Session-Token` header. A file holding anything else is refused, and no error
  carries the token.

  `ScaleReader`, the strict SCALE reader, is exported.

- 08dad6a: `runtimeAfter(node, header)` names the runtime that will execute the block
  after `header`: the earliest block a transaction sent while `header` is the
  node's best can land in. It reads `:pending_code` from `header`'s own state
  when present, and `:code` otherwise, through a read proof of the keys
  execution verification already uses, checked against `header`'s state root.
  The code hash is mapped through the runtime table, and code outside that table
  is refused. The node's `state_getRuntimeVersion` reports `:code` alone, so at a
  `set_code` block it names the runtime the next block no longer runs.
- 5b3e59e: Export `taggedLedger(bytes, kind)`: the ledger (8 for `transaction[v9]` and
  `contract-state[v6]`, 9 for `transaction[v12]` and `contract-state[v8]`) that a
  serialized transaction or contract state's own header tag names, refusing any
  other tag.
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

- Updated dependencies [88965ad]
- Updated dependencies [709a96c]
- Updated dependencies [2f9aff4]
  - @fluxpointstudios/orynq-sdk-core@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies [14bb540]
  - @fluxpointstudios/orynq-sdk-core@0.4.0

## 0.4.0

### Minor Changes

- 3e5a8ba: Expose bounded, independently replayable GRANDPA checkpoint advancement transcripts and history verification. Hosted follower maintenance retains its original trust scope and every accounting/history row while consuming verified descendants. Standing startup uses a distance-sized bounded allowance and recoverable retry holds; ordinary catch-up limits are unchanged.
- 2556602: Verify portable receipt batch proofs through certificate reconstruction, shape-bound Merkle paths, canonical census manifests and kind-3 Midnight commitments. Require a known batch author inside its window even when a caller pins its key. Identify finality checkpoints, enforce append-only checkpoint history across signed author documents, and expose lookup-only author revalidation.
- f0422aa: Add an immutable proof-presentation contract with current-state gas estimates, bounded transcript-refusal retries (JSON-RPC 1010/custom 104, including gas exhaustion) and headroom for concurrent insertions, local proving and wallet-supplied submission, and verification of its exact deployment and calls through authenticated execution and GRANDPA finality. Export the shared finalized-transaction verifier and identify the legacy ProofPublisher as a simulator. Preprod deployment and both circuits are rehearsed; the immutable mainnet deployment and both synthetic presentations were recorded on 2026-10-27 with independent fresh-consumer consensus-verified verdicts. Export the shared typed/legacy node-refusal decoder and retain numeric refusal codes in redacted source errors. Bind posted-proof trust roots to an allowlisted network genesis and both transactions’ encoded network ids and reject malformed private digests with value-free errors.
- 54d8bd9: Discover a portable Midnight receipt proof from retained gateway hints and an explicit node URL. Bind the requested receipt ID, content and certificate before independently proving execution, runtime and finality under the caller's current author policy. Bound all candidate and RPC traffic with one shared budget and resume forward progress separately from damaged-object repairs.
- dc99b03: Add explicit public RPC-only verification with transaction block hints and authenticated runtime, execution and timestamp witnesses after GRANDPA finality. Cache verified batch sets by source and trust policy while checking current batch-author roles and windows on every hit.
- 95e1f75: Reject duplicate policy JSON members, bind signing to an explicit parsed review, and require authenticated predecessor evidence for appended checkpoints. Label discovery as indexer-reported with author-window status, bound verifier diagnostics, suppress malformed source fields/RPC error bodies, and reject credential-bearing source URLs. CLI bundle errors no longer quote file contents; MCP author trust comes exclusively from the server policy.

### Patch Changes

- a8372ea: Keep posted-proof expectations and trusted finality checkpoints fixed throughout asynchronous verification, so caller mutations cannot relabel a verified transaction or change its deployment and trust configuration.
- 8ab961d: Ship the signed mainnet author policy and original finality checkpoint. Recognize the historical relay window and the hosted batch author, while preserving strict verification and isolating explicitly selected trust domains.
- 4448fd9: Require bounded finalized-node evidence before freeing an anchor claim, retain canonical scan progress and orphan provenance, validate contract-state roots, and typecheck journal regressions. Preserve ambiguous legacy attempts and document the configured-node trust boundary.
- Updated dependencies [ffa932e]
  - @fluxpointstudios/orynq-sdk-core@0.3.2
