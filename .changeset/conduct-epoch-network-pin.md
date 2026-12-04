---
"@fluxpointstudios/orynq-sdk-conduct": minor
"@fluxpointstudios/orynq-sdk-midnight-prover": minor
---

A trust epoch now pins the Midnight network its mandates' checkpoints name: `ConductTrustEpoch` gains a required `network`, and a schedule epoch without one is refused. `verifyConductCheckpoint`, `verifyConductCheckpointChain` and `conductCheckpointFollows` require one network per chain, the epoch's, and `endorseReplayCheckpoint` refuses a checkpoint whose network is not the one its current epoch pins. Add `network` to every pinned schedule epoch. An epoch that served mandates on two networks, and an ended chain pinned before this field whose links mix networks, now fail closed: only the current (last) epoch of a schedule takes new checkpoints, so keep one schedule per network. Mandates on the other network either move to a new schedule whose epoch pins the old quorum policy and that network, which keeps their endorsed chains verifying, or are reissued under a new policy; a chain whose links mix networks verifies under no schedule.

A checkpoint key or signature nonce that is not a canonical point encoding is now refused with a `TypeError`, like a small-order or mixed-order one, instead of the decoder's plain `Error`. Tests pin the eight small-order points, every non-canonical spelling, keys with a torsion component, the identity-key signature with R the identity and S = 0, and S at or above the group order, as roster keys, operator keys and signature nonces.
