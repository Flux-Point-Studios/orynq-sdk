---
"@fluxpointstudios/orynq-sdk-midnight-prover": patch
---

The conduct mutant registry (`circuits/conduct/mutants.json`, shipped with the
tests under `tests/conduct`) gains a mutant for every check of the v1 replay
contract that had none: the checkpoint size, the completion latch, the guard
sequence, the mandate, the predecessor root opening, the target root and the
prior spend, plus the window reset and the approval-only charge in both
directions. The suite finds the contract's checks from its compiled JS and
requires a mutant over each. Every mutant is killed in JS, where a mutant that
accepts the same step but writes another ledger counts as killed. Each mutant of
the `advance` circuits is also killed at ZKIR by its own constraints on its own
transcript, from the state the contract's JS reaches. A refused step must be
accepted; an accepted step must be refused or write another ledger. A registered
equivalent mutant, which only reshapes the transcript, must survive every case.
`pins.json` carries the new hash of `mutants.json`. The replay contract, the
circuits and their pinned ZKIR are unchanged.
