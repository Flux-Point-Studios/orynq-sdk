---
"@fluxpointstudios/orynq-sdk-conduct": patch
"@fluxpointstudios/orynq-sdk-midnight-prover": patch
---

Add experimental conduct checkpoint chains with Ed25519 quorum endorsements and a Compact replay profile for synthetic conduct checkpoints. A mandate's checkpoints form one chain: each binds its height, predecessor root and start and end replay cursors, the first starts at a fixed genesis cursor and every later one at its predecessor's end, so spend carries across checkpoints. Endorsements bind the chain position, the context and the caller-pinned quorum policy, whose threshold must exceed half the roster; verification counts distinct valid roster signatures. `endorseConductCheckpoint` checks the contract state the endorser read (the sealed start cursor, height and predecessor, the replay's end, the pinned verifier keys and an empty maintenance committee) and records one root per mandate and height before it signs. The replay deploys from a start cursor and carries prior spend between payment approvals, refusals, and egress in a bounded ledger checkpoint. Production checkpoint issuance, observation, and network integration are separate.
