# @fluxpointstudios/orynq-sdk-conduct

## 0.1.1

### Patch Changes

- 8e0589e: Add experimental conduct checkpoint chains with Ed25519 quorum endorsements and a Compact replay profile for synthetic conduct checkpoints. A mandate's checkpoints form one chain: each binds its height, predecessor root and start and end replay cursors, the first starts at a fixed genesis cursor and every later one at its predecessor's end, so spend carries across checkpoints. Endorsements bind the chain position, the context and the quorum policy, whose threshold must exceed half the roster; verification counts distinct valid roster signatures. A chain is verified under a trust schedule (`[{ trust, mandates, ended }]`: roster eras in rotation order, the last current, each serving its own mandates and naming each one's operator key, each ended era pinning every mandate's tip as `{ height, chainDigest }` or `null`; no policy and no mandate in two epochs), under the policy of the one epoch serving its mandate. A mandate never outlives its roster: endorsers sign only for the current epoch's mandates, so a rotation ends the outgoing epoch's mandates, whose history verifies under their own epoch only as exactly the pinned chain (`conductChainDigest` over every body), so a retired roster can neither extend, fork nor replace it. Operator keys are checked as curve points only where used. `verifyConductCheckpoint` verifies one link under the same schedule, and only for a mandate of its current epoch. Every public function copies its arguments once at the entry (`snapshotConductCheckpoint`, `snapshotConductTrust`, `snapshotConductTrustSchedule`, `snapshotConductLink`, mandates re-decoded from their own encoding) and reads only the copies, refusing a missing or extra field. Each checkpoint is authorized by its mandate's operator: `authorizeConductCheckpoint` refuses an operator key that is no curve point before recording anything, then signs the checkpoint's body digest (every field but the endorsements) and records one body per mandate and height. `endorseReplayCheckpoint`, exported from `@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay`, copies every argument once at the entry and signs only for a mandate of the current epoch of the endorser's pinned trust schedule, under that epoch's policy and with its operator key for the mandate, when the finalized deploy transaction is of the checkpoint's network and its initial state equals byte for byte what the pinned constructor deploys for the checkpoint (the deploy transaction and the current state each read with the ledger its own header tag names) (`replayDeployState`, with a maintenance authority that can sign nothing), the current state holds the completed replay at the checkpoint's end with no maintenance update applied, the predecessor carries a quorum under the current policy, and the mandate and pinned verifier keys match; it records the checkpoint's body digest per mandate and height before it signs, and re-signs only that body. An operator that signs two bodies at one position can stall its own chain there. The replay deploys from a start cursor and carries prior spend between payment approvals, refusals, and egress in a bounded ledger checkpoint. Production checkpoint issuance, observation, and network integration are separate.
- Updated dependencies [88965ad]
- Updated dependencies [709a96c]
- Updated dependencies [2f9aff4]
  - @fluxpointstudios/orynq-sdk-core@0.5.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.1

## 0.1.0

### Minor Changes

- 35dd4da: Add canonical v1 agent mandates, predicate compilation and runtime payment/egress guards with process-trace events. Guards require explicit accounting history (`"fresh"` or replay that must end at the event log's head) and an event sink for payments. A sink appends only if the log's head still equals the expected previous head and returns the new head, which the guard verifies before authorizing. The package ships that contract with its `MemoryGuardLog` reference, the guard log head (`nextGuardLogHead`) and a process-trace sink adapter (`processTraceSink`).

### Patch Changes

- 7c75f0c: `MandateGuard.head` reports the head the event sink last confirmed, so a sink cannot read the head it is expected to return. The documentation states that the guard trusts the host's log to perform the append and compare-and-swap it reports.
- Updated dependencies [14bb540]
- Updated dependencies [14bb540]
- Updated dependencies [ab2e261]
  - @fluxpointstudios/orynq-sdk-core@0.4.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.0
