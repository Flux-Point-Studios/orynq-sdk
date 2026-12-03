---
"@fluxpointstudios/orynq-sdk-midnight-prover": patch
---

The conduct mutant registry (`circuits/conduct/mutants.json`, shipped with the
tests under `tests/conduct`) gains a mutant for every check of the v1 replay
contract that had none: the checkpoint size, the completion latch, the guard
sequence, the mandate, the predecessor root opening, the target root and the
prior spend, plus the window reset and the approval-only charge in both
directions. Each one is killed in the suite, and each mutant of the `advance`
circuits is now compiled to ZKIR and killed there too. `pins.json` carries the
new hash of `mutants.json`. The replay contract, the circuits and their pinned
ZKIR are unchanged.
