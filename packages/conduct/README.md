# @fluxpointstudios/orynq-sdk-conduct

Canonical agent mandates, a predicate compiler and a deterministic runtime guard. Requires Node.js 20 or newer. ESM and CommonJS exports are supported.

```sh
npm install @fluxpointstudios/orynq-sdk-conduct @fluxpointstudios/orynq-sdk-process-trace
```

```ts
import { addSpan, createTrace } from "@fluxpointstudios/orynq-sdk-process-trace";
import {
  buildAllowlistRoot, MandateGuard, MemoryGuardLog, processTraceSink, type MandateV1,
} from "@fluxpointstudios/orynq-sdk-conduct";

const counterparties = ["supplier"];
const mandate: MandateV1 = {
  schemaVersion: 1n,
  mandateId: new Uint8Array(16).fill(1), // Use a fresh principal-chosen ID in production.
  principalDid: "did:key:z123456789",
  agentDid: "did:key:z987654321",
  didFormatVersion: 0n,
  spendCap: { asset: "lovelace", amount: 10_000_000n, windowSeconds: 3600n },
  counterpartyAllowlistRoot: buildAllowlistRoot(counterparties),
  egressPolicy: { mode: 0n, allowlistRoot: new Uint8Array(32) },
  approvedMeasurementSetRoot: new Uint8Array(32),
  validityWindow: { notBefore: 1_790_000_000n, notAfter: 1_800_000_000n },
  disclosurePolicy: { committeeId: "example", threshold: 2n, committeeSize: 3n },
};

const log = new MemoryGuardLog(); // Stand-in for a durable log with the same append contract.
const run = await createTrace({ agentId: "agent-1" });
const span = addSpan(run, { name: "payments" });
const recordTrace = processTraceSink(run, span.id);
let clock = 0n;
const guard = new MandateGuard({
  mandate,
  counterpartyAllowlist: counterparties,
  history: "fresh", // The log is empty. A restarted host passes log.history() instead.
  now: () => clock,
  async onEvent(event, previous) {
    const head = log.append(event, previous); // Refuses unless the log's head is still `previous`.
    await recordTrace(event); // Resolves once the process trace holds the event.
    return head; // The guard authorizes only if this is the head its own append produces.
  },
});

clock = BigInt(Math.floor(Date.now() / 1000)); // One clock sample stamps and enforces the action.
const decision = await guard.enforceAsync({
  kind: "payment", asset: "lovelace", amount: 6_000_000n, counterparty: "supplier", timestamp: clock,
});
// Execute the payment only when decision.allowed is true.
console.log(decision.allowed, run.events.length, guard.head);
```

The example DIDs satisfy the schema pattern; they are not verified identities. The zero measurement root makes no hardware-attestation claim. `MemoryGuardLog` forgets everything when the process exits, so a production host replaces it with durable storage that implements the [event sink contract](#accounting-state-and-the-event-sink).

## Mandates and commitments

`encodeMandate` and `decodeMandate` implement the [v1 CDDL](docs/mandate-v1.cddl). Integers are unsigned 64-bit `bigint` values. The strict deterministic CBOR subset uses shortest encodings, definite lengths and bytewise sorted unique map keys. Noncanonical bytes, malformed UTF-8, unknown keys, floats, tags, negatives, null and trailing bytes reject. A leading Unicode BOM is text data and is preserved.

`mandateCommitment` returns SHA-256 of `orynq:conduct:mandate:v1|` followed by canonical CBOR; `mandateCommitmentHex` returns lowercase hex. Both validate the mandate, including when passed encoded bytes. These functions do not sign mandates, verify principal authority or authenticate DID keys.

`buildAllowlistRoot` hashes UTF-8 members encoded as canonical CBOR using `orynq:conduct:allowlist:leaf:v1|`, deduplicates and sorts their hashes, then combines pairs under `orynq:conduct:allowlist:node:v1|`. Odd nodes are promoted unchanged; the empty root is zero. Both guard and compiler verify supplied allowlists against the mandate roots.

A v2 mandate (`MandateV2`) is a v1 mandate with two more fields, `counterpartyAllowlistRootV2` and `egressAllowlistRootV2`: the roots of its v2 allowlist trees, which the conduct v2 circuits walk. `buildAllowlistRootV2` builds the same tree over each member's v1 leaf wrapped as `allowlistLeafV2(leaf)`, SHA-256 of `orynq:conduct:allowlist-leaf:v2` zero-padded to 32 bytes and the leaf, so a node, the root or zero bytes is no leaf of it. `issueMandateV2(mandate, { counterparties, egress })` computes both roots from the lists and refuses lists whose v1 roots are not the mandate's, and an egress list under deny-all, whose v2 root is zero. `checkMandateV2Lists` refuses a v2 mandate whose roots are not those of the given lists; `validateMandateV2` requires each v2 root to be 32 bytes and zero exactly when the v1 root beside it is. `mandateCommitmentV2` is C2, SHA-256 of `orynq:conduct:mandate:v2|`, the v1 CBOR and the two v2 roots; the v1 CBOR and C are unchanged. An issuer-authenticated C2 is the identity of a v2 mandate: C does not cover the v2 roots, and `validateMandateV2` reads no member list, so C and `validateMandateV2` together do not pin them, and two v2 mandates may share C. Locate a v2 mandate by C2. `mandateAtomsCommitmentV2` is K2, the atoms commitment the v2 circuits hold: SHA-256 of `orynq:conduct:mandate-atoms:v2` zero-padded to 32 bytes, C, the validity window, the asset's domain-separated v2 digest (`assetDigestHex`, never the v1 asset hash), the cap and window, the egress mode and the two v2 roots, each uint as 8 little-endian bytes. Both are functions of the v2 mandate's own bytes. The known answers are Python-computed (`tests/fixtures/mandate-v2-vectors.py`).

## Runtime guard

`evaluate(action)` uses the supplied action time, returns a decision and changes no state. It is the explicit-time path for previews and circuit parity. It is not an authorization to execute an effect.

`enforce(action)` uses a guard-owned Unix-seconds clock (`now: () => bigint`, defaulting to the system clock). Action timestamps must fall in the clock's current fixed, epoch-aligned window, `floor(now() / windowSeconds)`, must not be later than the clock and cannot precede the last enforced action timestamp. The clock cannot move backward. Both action time and clock time must satisfy mandate validity `[notBefore, notAfter)` for authorization. Inject clocks only from trusted host code; never derive them from agent input. Stamp each action from the same clock sample the guard reads, as in the example: two separate clock reads can fall on either side of a window boundary, and the guard then throws.

Actions contain exactly their typed fields. Payment amounts must be at least one base unit. Asset identifiers are bounded to 128 UTF-8 bytes; counterparties, egress destinations and allowlist members to 256 bytes. Committee IDs are bounded to 128 UTF-8 bytes. Denial rules use fixed text; caller-supplied values occur only in typed action fields. The action digest commits every recorded action field. Invalid shapes and timestamps throw before changing spend, sequence or events.

The guard builds and canonicalizes the complete trace-safe event and its log head before reserving allowed payment spend. It freezes the event and action, reserves spend, then calls `onEvent`. The synchronous method rejects any returned promise or thenable with an error directing callers to `enforceAsync`. `enforceAsync` requires a sink and returns a decision only after that sink resolves to the appended head; overlapping enforcement rejects while it is pending. Async sinks must return their promise. Detached work (`void addEvent(...)`) cannot be observed by the guard and must not be used as a sink.

A synchronous throw or async rejection propagates, leaves the reservation consumed and makes the instance refuse further enforcement. Restore a new guard from the event log after resolving the sink failure. Denials reserve no spend. Exactly reaching the cap is allowed. `spentInWindow(timestamp)` reports the spend of the latest window that holds an allowed payment and `0n` for every other window; enforcement never charges an earlier window, so older totals are discarded. Verdict precedence is validity, asset, counterparty, cap for payments; validity, deny-all, destination membership for egress.

Execute effects only after a successful allowed return. An authorization records reserved spend; the guard has no evidence of whether the effect executed. A crash after logging but before execution conservatively consumes that reservation.

## Accounting state and the event sink

`history` is a required constructor field; there is no default accounting state. Pass `"fresh"` only when the mandate's event log is empty. Otherwise pass `{ events, head }` read from the log: the complete ordered events from sequence zero and the head the log reports. Replay checks each event's fields, digest, commitment, times and denial rule, re-derives its decision, and must end exactly at `head`. A truncated log, a renumbered log or a rewritten log of the same length throws `GuardConfigError`.

Payment enforcement requires an event sink. Without `onEvent`, `enforce` throws for payments before reserving anything; egress enforcement and `evaluate` keep working.

The sink contract: `onEvent(event, previous)` appends `event` to the mandate's log only if the log's head still equals `previous`, comparing both count and hash, and must otherwise throw or reject without writing. It returns the log's head after the append, or a promise of it for `enforceAsync`. The guard compares that head with the head its own append produces. A missing or different head refuses the authorization and the guard refuses further enforcement until restored from the log. Every guard appends where its history ends, so a second live guard for the same log, a restart that declares `"fresh"` against a non-empty log, or a guard restored from a stale or forged copy of the log presents a `previous` head the log no longer has. Its append fails and it returns no authorization. A sink that reports its real state after skipping the append, writing elsewhere or holding another position returns a different head and is refused as well.

The log head is `{ count, hash }`. `GUARD_LOG_GENESIS` is the empty log: count `0n` and 32 zero bytes. Appending event `n` sets `hash = SHA-256("orynq:conduct:guard:log:v1|" ‖ previous hash bytes ‖ canonical JSON of the event data)`, where the event data is the `data` that `toProcessTraceEvent` emits, so the head can be recomputed from trace events. `nextGuardLogHead(head, event)` returns the next head and throws unless `event.seq` equals `head.count`. `guard.head` is the head the sink last confirmed, or the restored head; it does not move while an append is in flight, so a sink cannot read the head it is expected to return.

`MemoryGuardLog` is the reference implementation the tests use: `append(event, previous)` follows the contract and returns the new head, and `history()` returns `{ events, head }`. A durable host keeps the same behavior in storage it controls, for example a transaction that compares the stored head with `previous`, inserts the event keyed by mandate commitment and sequence, and advances the head; or a head file compared before one file per sequence is created exclusively (`O_EXCL`). Keep the head where whoever can rewrite or truncate the events cannot roll it back: a separate store, a signed checkpoint or an anchored commitment. A head stored and rewritten together with the events detects accidental damage only.

The guard trusts the history, head and clock its host supplies, and it trusts the host's log to perform the append and the compare-and-swap. The head check catches a sink that reports its real state; it cannot prove that the append or the compare-and-swap happened. A sink can compute the expected head with `nextGuardLogHead(previous, event)` without writing anything, and a sink that ignores `previous` can accept a second writer whose event is byte-identical to the first (the same action at the same clock second). The guard does not authenticate the log, the head or the storage.

## Process-trace integration

`processTraceSink(run, spanId, visibility = "private")` records each guard event in a process-trace span as a `CustomEvent` and returns the `addEvent` promise. Composed after the durable log append, as in the example, `enforceAsync` authorizes only after the trace holds the event and refuses when recording fails. It reports no log head, so a guard refuses it as its only sink: process-trace runs live in memory and are not an accounting log. Trace events keep the visibility they are given; guard events default to `"private"`.

`toProcessTraceEvent` returns the real process-trace `CustomEvent` with `kind: "custom"` and `eventType: "orynq.conduct.guard.v1"`. The caller supplies the containing trace's ID, numeric sequence, ISO timestamp and visibility. Guard sequence, action time, guard clock time (`enforcedAt`) and amounts are lossless decimal strings inside `data`. Both functions check event fields, the denial reason and rule, and action digests before producing JSON-safe data accepted by existing `computeEventHash` and rolling hashes. Action time and guard clock time are independent of the informational trace timestamp. Payload types are `orynq.conduct.guard.action.v1` and `orynq.conduct.guard.denial.v1`; action digests use `orynq:conduct:guard:action:v1|`.

### Guard event v2

`new MandateGuard({ ..., eventVersion: 2 })` writes `orynq.conduct.guard.v2` events instead; a guard writes v1 unless it names 2, and v1 bytes are unchanged. A v2 event has a fixed width so a circuit can open it with one class per template, as [docs/guard-event-v2.cddl](docs/guard-event-v2.cddl) specifies:
- every decimal (guard sequence, action time, guard clock, amount) is 20 digits, zero-padded;
- the asset is `assetDigestHex(asset)`, SHA-256 of `orynq:conduct:asset:v1|` and the asset's CBOR text;
- the counterparty or destination is its allowlist leaf, the leaf `buildAllowlistRoot` hashes, so a membership proof starts from the event's own value;
- the action digest is `actionDigestV2Hex(action)`, over the fixed-width fields with the domain `orynq:conduct:guard:action:v2` zero-padded to 32 bytes.

Each type string has one encoding: an event of a v2 type with a v1 action digest, or the reverse, is refused, and a guard restores only from a history of its own version. `toProcessTraceEvent` and `processTraceSink` copy the event once and derive its custom type, its data and the trace check from that copy.

A v2 guard run is one process trace of its mandate's guard events alone, so every event opens from the rolling root the previous one left. Before it appends a v2 event, `processTraceSink` requires the trace to be empty, or to end with the v2 guard event that a `processTraceSink` recorded for the same mandate at the previous guard sequence; otherwise it rejects and the trace is unchanged. An event appended to the trace by anything else ends the run: every later v2 event is refused, a retry included. If another append lands between the check and the append, the event is refused and the trace takes no further v2 event. The trace event hash is process-trace's own (`poi-trace:event:v1|`), unchanged.

## Scope

The guard does not enforce `agentDid`, `approvedMeasurementSetRoot` or `disclosurePolicy`. It does not authenticate the agent or principal, verify hardware measurements, execute disclosure thresholds, observe bypassed traffic or establish trace completeness. It serializes concurrent guards only through a log that implements the sink contract. Route all outbound effects through guards with a trusted clock and complete durable evidence.

## Predicate compiler

`compileMandatePredicate(mandate, allowlists).buildArgs(action, priorSpent)` emits the ordered 12-slot `PREDICATE_LAYOUT`. `VERDICT` / `VERDICT_NAME` pin the eight verdict codes. `assetTag` uses the low 31 bytes of SHA-256, fitting below 2^248. The committed guard and predicate fixtures preserve boundary cases and precedence for future circuit parity checks.

The compiler produces inputs; it does not prove compliance. Membership flags and prior spend remain witness inputs until a circuit binds them to authenticated state and exact committed event bytes. Circuit proofs, integrated checkpoint attestation, keeper operation, disputes and insurance settlement are separate integrations.

## Development and provenance

From the workspace root, build the workspace dependencies (`pnpm --filter "@fluxpointstudios/orynq-sdk-conduct..." build`), then run `pnpm exec vitest run packages/conduct/tests`; the restart and composition suites run hosts as child processes that load the built dependencies. Build dependencies before `pnpm --filter @fluxpointstudios/orynq-sdk-conduct typecheck`. `pnpm --filter @fluxpointstudios/orynq-sdk-conduct test:mutations` runs every catalogued mutant against every conduct test, including the child-process suites, after the unmutated suite passes in the same isolated layout; pass mutant names to run a subset. Set `TMPDIR` to choose its evidence directory. Golden mandate bytes, action digests, guard verdicts, denial rule texts, log heads and predicate tuples are reviewed compatibility artifacts; update them only for a deliberate format change.

Adapted from the Apache-2.0 mandate and guard packages in Flux Point Studios' proof-of-agent-conduct. This distribution modifies their namespace, schema version, trace integration and input/state handling. The package remains [Apache-2.0](LICENSE).

## Experimental checkpoint endorsements

A mandate's replayed conduct forms one chain of checkpoints. Each `ConductCheckpointV1` names its `height` in the chain, the root of the checkpoint below it (`predecessorRoot`) and the replay cursor it starts and ends at: the trace's rolling root, the next guard log sequence, the least trace sequence the next event may carry, the spend window, the spend approved in it and the last action and guard clocks, as the replay contract's ledger holds them. The checkpoint at height 0, and only that one, has the genesis predecessor root `CONDUCT_CHAIN_GENESIS_ROOT` (32 zero bytes) and starts at `CONDUCT_GENESIS_CURSOR`: the process-trace genesis root, guard sequence 0, trace sequence 0, window 0, no spend and zero clocks. Every later checkpoint starts at its predecessor's end cursor. A spend cap therefore holds across the chain as the replay contract holds it inside one checkpoint: a checkpoint cannot restart its window's spend, its guard sequence or its trace.

`conductCheckpointRoot(checkpoint)` is the SHA-256 of the canonical CBOR array of the domain `orynq:conduct:checkpoint-root:v1`, the mandate commitment, the height, the predecessor root and the start and end cursors (each the rolling root followed by the six uint64 counters, in the order above). Through its predecessor root it commits to the whole chain below it. `conductCheckpointDigest(checkpoint, trust)` is the SHA-256 of the canonical CBOR array of the domain `orynq:conduct:checkpoint:v1`, the network, contract address, provider, guard run id, mandate commitment, height, predecessor root, checkpoint root, verifier keys digest and measurement digest, followed by the threshold and the lexicographically sorted raw public keys. An Ed25519 signer signs those 32 bytes directly. The threshold must exceed half the roster, so any two quorums share an endorser.

Ed25519 is verified strictly (RFC 8032 decoding, `@noble/curves` with `zip215: false`) and every roster key, operator key and signature nonce R must also be a point of the prime-order subgroup. The identity and the other seven points of order dividing 8, every point with a torsion component and every non-canonical spelling (y + p, or a set sign bit on a point whose x is 0) are refused as keys with a `TypeError` and count for nothing as R, and S must be below the group order. A verifier that skips these checks accepts, for example, the identity key with R the identity and S = 0 as a signature over any message, and its owner's signatures under a key with a torsion component. `tests/redteam/ed25519-controls.test.ts` pins every case beside such a control. Commitments, roots and digests are lowercase 32-byte hex and every counter is a uint64.

`verifyConductCheckpoint(expected, schedule, endorsements, predecessor)` verifies one link of a mandate the schedule's current epoch serves (below), under that epoch's policy, and refuses a checkpoint of any other mandate, an ended epoch's included: one link cannot show it lies on the pinned history, so an ended mandate's chain is verified whole with `verifyConductCheckpointChain`. It accepts when `expected` names the current epoch's network and follows `predecessor` (same network and mandate, the next height, `predecessorRoot` equal to the predecessor's root, start cursor equal to its end cursor; `null` for the checkpoint at height 0) and at least the threshold of distinct roster keys sign its digest. An entry that is not such a signature (malformed, duplicated, off the roster, over other bytes) counts for nothing and does not veto a quorum beside it. A list longer than twice the roster is refused before any signature is checked, and an entry for a key already counted is skipped, so verification checks at most twice as many signatures as the roster has keys. The predecessor must itself be verified. `verifyConductCheckpointChain(links, schedule)` walks a chain from height 0 under a trust schedule (below). Provide the expected checkpoints and the schedule through your application's trust configuration.

A v2 checkpoint (`ConductCheckpointV2`, for the conduct v2 replay) carries `generation: CONDUCT_REPLAY_V2` (`orynq:conduct-replay:v2`), its mandate's C2 as `mandateCommitment`, and v2 cursors: the rolling root, the next guard sequence, the trace sequence floor and `state`, the run's salted commitment to the window, spend and clocks, which stay private. Its root, body digest and endorsement digest are those above under the domains `orynq:conduct:checkpoint-root:v2`, `orynq:conduct:checkpoint-body:v2` and `orynq:conduct:checkpoint:v2` (Python-computed known answers in `tests/fixtures/checkpoint-v2-vectors.py`); a checkpoint with no `generation` is v1, and its bytes and digests are unchanged. A v2 checkpoint follows only a v2 predecessor. It starts at the predecessor's end cursor, or at a new trace: a restarted process opens a new dedicated trace, so the start may be the process-trace genesis root at trace sequence 0, with the guard sequence and the state carried over exactly. At height 0 it starts at the genesis root and guard and trace sequence 0; its state is salted, and the replay contract, which opens it, requires it to be the zero state.

Every public function copies its arguments once at the entry, field by field with type checks (`snapshotConductCheckpoint`, `snapshotConductTrust`, `snapshotConductTrustSchedule`, `snapshotConductLink`, and a mandate re-decoded from its own encoding), and reads only the copies after: a getter or Proxy that answers differently on another read cannot show one value to a check and another to a digest. Checkpoints, cursors, trust policies and links with a missing or extra field are refused.

### Trust schedule and roster rotation

A trust schedule (`ConductTrustSchedule`) is the ordered list of roster eras, the last one current: `[{ network, trust, mandates, ended }]`, where `network` is the Midnight network every checkpoint of the epoch's mandates names (a printable identifier such as `preprod`), `trust` is a quorum policy no other epoch has, `mandates` maps each mandate commitment the epoch serves to its operator's Ed25519 public key, and `ended` pins, for an epoch a rotation closed, where each of its mandates stopped: `{ height, chainDigest }`, or `null` for one that never started. A mandate commitment appears in exactly one epoch; every epoch before the current one pins exactly the mandates it served, and the current one pins none. `snapshotConductTrustSchedule` validates and copies a schedule once per call. It checks operator keys for form only; a call checks the one operator key it uses as a curve point, so a schedule's size does not multiply key checks.

A mandate never outlives its roster. Endorsers sign only for mandates of the current epoch, under its policy and with its operator key for the mandate, and count a predecessor only with a quorum under that same policy. A rotation, a new last epoch, therefore ends every mandate of the outgoing epoch for honest endorsers: none of its checkpoints is endorsed again, at any height, its genesis included. Principals issue new mandates, with new commitments, under the new roster.

`verifyConductCheckpointChain(links, schedule)` finds the one epoch serving the chain's mandate and accepts when the chain starts at height 0 on that epoch's network, every link follows the one before it on the same network, and every link carries a quorum under that epoch's policy. It refuses a chain whose mandate no epoch serves, or whose links mix policies or networks: one mandate's chain lies on one network. For a mandate of an ended epoch it also requires the chain to end exactly at the pinned tip: the pinned height, and `conductChainDigest` of its checkpoints equal to the pinned digest. That digest covers every checkpoint's body in order (a checkpoint's root fixes its predecessors' cursors but not their labels), so the retired roster, whose keys may since be lost or compromised, can neither extend, fork, relabel nor replace an ended mandate's history; a mandate pinned `null` has no chain.

To rotate: verify each mandate of the outgoing epoch to its tip under the current schedule and pin it in that epoch's `ended` (its last height and `conductChainDigest`, or `null` if it has no checkpoint), append the new epoch with the mandates it serves, and pin the resulting schedule identically on every endorser and every verifier, as one coordinated configuration change. A checkpoint the outgoing roster endorsed after the tip was taken is outside the pinned history: `verifyConductCheckpointChain` refuses every chain containing it, and `verifyConductCheckpoint` refuses every link of an ended epoch's mandate.

### Endorser obligations

The chain is single only because endorsers make it so. An endorser must never sign two different checkpoint bodies (`conductCheckpointBodyDigest`) at one mandate and height, and must sign only a checkpoint the ledger holds. The signer that enforces both, `endorseReplayCheckpoint`, lives with the replay contract it endorses, in `@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay`: whether a deployment is honest is a question about that contract's deploy state, which only its generated code can answer. Its obligations are stated in `packages/midnight-prover/onchain/conduct-v1/README.md`. This package supplies what it is built from: `conductCheckpointFollows`, `conductCheckpointSigners` (the distinct valid roster signatures, read once per entry, at most twice the roster's entries), `conductCursorsEqual`, `conductVerifierKeysDigest`, `snapshotConductTrustSchedule` (the validated trust schedule, below), `conductTrustDigest` (a digest of a roster and threshold, for comparing configurations) and `mandateAtomsCommitment` (K, the atoms commitment the conduct circuits and the replay contract hold).

### Operator authorization

Guard events carry no authentication: anyone holding a mandate's plaintext can build events and replay them, so first-come endorsement alone would let made-up traces, or different prefixes of one trace, take a position first and leave none with a quorum. Each checkpoint is therefore authorized by its mandate's operator, the guard runner. `conductCheckpointBodyDigest(checkpoint)` is the SHA-256 of the canonical CBOR array of `orynq:conduct:checkpoint-body:v1` and every checkpoint field but the endorsements: the network, contract address, provider, guard run id, mandate commitment, height, predecessor root, root (and so both cursors), verifier keys digest and measurement digest. `authorizeConductCheckpoint(operator, checkpoint)` is the operator's signer: it refuses an operator key that is no valid curve point before recording anything, then records the body digest at `<mandateCommitment>:<height>` through the operator's `claim` (the same `ConductSigner` contract as an endorser's: atomic, durable, outliving key rotation and restores), refuses another body there, and signs the body digest with Ed25519. A retry of the same body signs it again. `conductOperatorSigned(checkpoint, operatorPublicKey, signature)` checks such a signature strictly. The trust schedule names each mandate's operator key, and an endorser refuses a checkpoint without that key's signature over its body.

Liveness rests on two disciplines, neither of which can make a second chain verify. An operator that signs two different bodies at one position (by losing its claim record or misbehaving) can split the endorsers between them and freeze its own chain at that height; endorsers that equivocate, or lose their claim records, can do the same within the `2 * threshold - roster size` bound below. And endorsers or verifiers that pin different trust schedules refuse one another's checkpoints. Each shows as a missing checkpoint at a height. A rotation ends the outgoing epoch's mandates by design, which is not a liveness failure: their principals issue new mandates under the new roster.

Two bodies at one position reach a quorum under one policy only if at least `2 * threshold - roster size` endorsers sign both. A roster tolerates fewer equivocating endorsers than that number, not fewer than the threshold: a 2-of-3 roster tolerates none, 3-of-4 one and 5-of-7 two. Size the roster for the equivocation it must survive.

The verification covers the endorsed chain and quorum. Application wiring must establish that the expected state is what finalized on the named network, authenticate the issued mandate and measurement, and obtain separate evidence for payment or egress effects.
