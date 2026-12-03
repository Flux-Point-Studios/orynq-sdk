---
"@fluxpointstudios/orynq-sdk-midnight-prover": patch
---

The conduct mutant registry (`circuits/conduct/mutants.json`, shipped with the
tests under `tests/conduct`) gains a mutant for every check of the v1 replay
contract that had none: the checkpoint size, the completion latch, the guard
sequence, the mandate, the predecessor root opening, the target root and the
prior spend, plus the window reset and the approval-only charge in both
directions. The suite finds the contract's checks from its compiled JS and
requires a mutant over each. Every mutant is killed in JS, where a changed
ledger counts as a kill. Each mutant of the `advance` circuits is also killed
at ZKIR: on one transcript of the same step from the same state, its constraints
and the contract's disagree, and the kill fails when the contract's constraints
replace the mutant's. `pins.json` carries the new hash of `mutants.json`. The
replay contract, the circuits and their pinned ZKIR are unchanged.
