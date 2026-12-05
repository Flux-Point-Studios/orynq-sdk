---
"@fluxpointstudios/orynq-sdk-conduct": minor
---

Conduct v2 replay support. `mandateAtomsCommitmentV2` is K2, the v2 atoms commitment: SHA-256 over `orynq:conduct:mandate-atoms:v2` zero-padded to 32 bytes, C, the validity window, the asset's domain-separated v2 digest, the cap and window, the egress mode and both v2 roots, with Python known answers. The README and the `MandateV2` and `validateMandateV2` comments state that an issuer-authenticated C2, never C, identifies a v2 mandate, and the mandate v2 known answers are regenerated from honest mandates whose v1 roots are their lists' roots.

Checkpoints gain a second generation: `ConductCheckpointV2` carries `generation: CONDUCT_REPLAY_V2` (`orynq:conduct-replay:v2`), its mandate's C2 and v2 cursors (`ConductReplayCursorV2`: rolling root, guard and trace sequence, and the run's salted state commitment). Its root, body digest and endorsement digest use their own v2 domains, with Python known answers. A v2 checkpoint follows only a v2 predecessor, at its end cursor or at a new dedicated trace with the guard sequence and state carried over. Every checkpoint function takes either generation (`ConductCheckpoint`); v1 checkpoints, their bytes and their digests are unchanged.
