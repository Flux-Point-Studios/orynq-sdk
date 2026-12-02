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

`conductCheckpointRoot(checkpoint)` is the SHA-256 of the canonical CBOR array of the domain `orynq:conduct:checkpoint-root:v1`, the mandate commitment, the height, the predecessor root and the start and end cursors (each the rolling root followed by the six uint64 counters, in the order above). Through its predecessor root it commits to the whole chain below it. `conductCheckpointDigest(checkpoint, trust)` is the SHA-256 of the canonical CBOR array of the domain `orynq:conduct:checkpoint:v1`, the network, contract address, provider, guard run id, mandate commitment, height, predecessor root, checkpoint root, verifier keys digest and measurement digest, followed by the threshold and the lexicographically sorted raw public keys. An Ed25519 signer signs those 32 bytes directly. The threshold must exceed half the roster, so any two quorums share an endorser. Commitments, roots and digests are lowercase 32-byte hex and every counter is a uint64.

`verifyConductCheckpoint(expected, trust, endorsements, predecessor)` accepts when `expected` follows `predecessor` (same mandate, the next height, `predecessorRoot` equal to the predecessor's root, start cursor equal to its end cursor; `null` for the checkpoint at height 0) and at least the threshold of distinct roster keys sign its digest. An entry that is not such a signature (malformed, duplicated, off the roster, over other bytes) counts for nothing and does not veto a quorum beside it. A list longer than twice the roster is refused before any signature is checked, and an entry for a key already counted is skipped, so verification checks at most twice as many signatures as the roster has keys. The predecessor must itself be verified. `verifyConductCheckpointChain(links, schedule)` walks a chain from height 0 under a trust schedule (below). Provide the expected checkpoints and the schedule through your application's trust configuration.

Every public function copies its arguments once at the entry, field by field with type checks (`snapshotConductCheckpoint`, `snapshotConductTrust`, `snapshotConductTrustSchedule`, `snapshotConductLink`, and a mandate re-decoded from its own encoding), and reads only the copies after: a getter or Proxy that answers differently on another read cannot show one value to a check and another to a digest. Checkpoints, cursors, trust policies and links with a missing or extra field are refused.

### Trust schedule and roster rotation

A trust schedule (`ConductTrustSchedule`) is the ordered list of roster eras, epoch 0 first and the last one current: `[{ trust, anchors, closed }]`, where `trust` is a quorum policy no other epoch has, `anchors` maps the commitment of each mandate that continues from the epoch before to its chain tip, `{ height, root }`, and `closed` is the sorted, duplicate-free list of commitments of the mandates the rotation ends. Epoch 0 anchors and closes nothing. No epoch both anchors and closes a commitment, and once an epoch closes a commitment no later epoch anchors it. Heights belong to each mandate, so a rotation is not a height: it is the moment the new epoch is pinned, and the anchors are what carry live mandates across it.

`verifyConductCheckpointChain(links, schedule)` walks a mandate's chain from height 0 and assigns every link to one epoch. The chain starts under the earliest epoch that does not anchor the mandate and under whose policy the genesis carries a quorum. Each link must follow the one before it and carry a quorum under the chain's epoch at that point. The chain passes from epoch k into epoch k + 1 only at the link at epoch k + 1's anchor for the mandate, which must have exactly the anchored height and root (that link itself carries epoch k's quorum); several rotations anchored at one tip are passed at that link. A chain that diverges from an anchor, meets a rotation that does not anchor it, or ends before reaching the current epoch is refused, as is any chain of a mandate some epoch closed and any chain starting after an epoch that anchored its mandate. The schedule is validated and copied once per call.

`requireConductContinuation(checkpoint, predecessor, schedule)` is the endorser's side of the same rule, and gives the policy to sign under: always the current epoch's. When the current epoch anchors the checkpoint's mandate, it admits as predecessor only the anchored tip itself (by height and root) or a later checkpoint with a quorum under the current policy, and nothing at or below the anchored height, genesis included. When it does not, it admits a genesis, or a predecessor with a quorum under the current policy. It admits nothing for a mandate any epoch closed, and no genesis for a mandate any epoch anchored. A retired roster's quorum admits nothing, so keys that are retired, lost or compromised cannot vouch for any checkpoint after the rotation, whatever its height.

To rotate: collect every mandate commitment any outgoing endorser has claimed a position for (the union of their claim stores). Each must appear in the new epoch, anchored or closed. For each mandate that continues, verify its chain to its tip under the outgoing schedule and anchor that tip; list every other one as closed. A mandate's anchors must rise from epoch to epoch: a later epoch anchors it strictly higher than any earlier anchor, or re-anchors the identical tip (same height and root) when several rotations pass before it moves; validation refuses any other anchor. Then pin the new schedule, identically, on every endorser and every verifier, as one coordinated configuration change. A closed mandate is refused at the endorser and in the chain from then on, a restarted genesis included; its principal issues a new mandate. Code cannot check that the rotation is complete: a mandate the new epoch neither anchors nor closes, and that no earlier epoch anchored or closed, reopens at genesis with its spend starting at zero.

### Endorser obligations

The chain is single only because endorsers make it so. An endorser must never sign two different checkpoint bodies (`conductCheckpointBodyDigest`) at one mandate and height, and must sign only a checkpoint the ledger holds. The signer that enforces both, `endorseReplayCheckpoint`, lives with the replay contract it endorses, in `@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay`: whether a deployment is honest is a question about that contract's deploy state, which only its generated code can answer. Its obligations are stated in `packages/midnight-prover/onchain/conduct-v1/README.md`. This package supplies what it is built from: `conductCheckpointFollows`, `conductCheckpointSigners` (the distinct valid roster signatures, read once per entry, at most twice the roster's entries), `conductCursorsEqual`, `conductVerifierKeysDigest`, `requireConductContinuation` (the current trust epoch's admission of a predecessor, below), `conductTrustDigest` (a digest of a roster and threshold, for comparing configurations) and `mandateAtomsCommitment` (K, the atoms commitment the conduct circuits and the replay contract hold).

### Operator authorization

Guard events carry no authentication: anyone holding a mandate's plaintext can build events and replay them, so first-come endorsement alone would let made-up traces, or different prefixes of one trace, take a position first and leave none with a quorum. Each checkpoint is therefore authorized by its mandate's operator, the guard runner. `conductCheckpointBodyDigest(checkpoint)` is the SHA-256 of the canonical CBOR array of `orynq:conduct:checkpoint-body:v1` and every checkpoint field but the endorsements: the network, contract address, provider, guard run id, mandate commitment, height, predecessor root, root (and so both cursors), verifier keys digest and measurement digest. `authorizeConductCheckpoint(operator, checkpoint)` is the operator's signer: it records the body digest at `<mandateCommitment>:<height>` through the operator's `claim` (the same `ConductSigner` contract as an endorser's: atomic, durable, outliving key rotation and restores), refuses another body there, and signs the body digest with Ed25519. A retry of the same body signs it again. `conductOperatorSigned(checkpoint, operatorPublicKey, signature)` checks such a signature strictly. An endorser pins each mandate's operator key and refuses a checkpoint without that key's signature over its body.

Liveness still rests on three parties' discipline, none of which can make a second chain verify. An operator that signs two different bodies at one position (by losing its claim record or misbehaving) can split the endorsers between them and freeze its own chain at that height. Endorsers that equivocate, or lose their claim records, can do the same, within the `2 * threshold - roster size` bound below. And endorsers or verifiers that pin different trust schedules refuse one another's checkpoints: a mandate a rotation did not anchor, or anchored at another tip, stops there. Each shows as a missing checkpoint at a height. A rotation alone freezes nothing: an endorser's claim records the checkpoint's body, which no policy changes, so a key kept across a rotation re-signs the identical body under the new policy even after endorsing it under the old one, and refuses only another body.

Two bodies at one position reach a quorum under one policy only if at least `2 * threshold - roster size` endorsers sign both. A roster tolerates fewer equivocating endorsers than that number, not fewer than the threshold: a 2-of-3 roster tolerates none, 3-of-4 one and 5-of-7 two. Size the roster for the equivocation it must survive.

The verification covers the endorsed chain and quorum. Application wiring must establish that the expected state is what finalized on the named network, authenticate the issued mandate and measurement, and obtain separate evidence for payment or egress effects.
