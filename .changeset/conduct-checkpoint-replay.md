---
"@fluxpointstudios/orynq-sdk-conduct": patch
"@fluxpointstudios/orynq-sdk-midnight-prover": patch
---

Add experimental Ed25519 checkpoint endorsement verification and a Compact replay profile for synthetic conduct checkpoints. Endorsements bind the context and caller-pinned quorum policy. The replay carries prior spend between payment approvals, refusals, and egress in a bounded ledger checkpoint. Production checkpoint issuance, observation, and network integration are separate.
