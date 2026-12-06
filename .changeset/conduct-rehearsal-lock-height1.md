---
"@fluxpointstudios/orynq-sdk-anchors-midnight-submit": patch
---

The PoAC preprod rehearsal (`rehearsal/conduct-preprod.ts`) reaches replay height 1, and its lock, intent identity and intent binding move into a tested module, `rehearsal/lock.ts`:

- **Height 1.** An approved intent naming two deploys and three steps takes the run past height 0. It deploys a second checkpoint following the first from its end cursor on the node, then sends that checkpoint's `st_pa` and `st_pd4` (the denial) step proofs. The guarded payments are midnight-prover's `cumulative` case. Each completed checkpoint is recorded once in `--out`, and `recover` returns every receipt.
- **Intent identity.** The identity is the sha256 of the intent's normalised values, so `"1"` and `"1.0"` DUST, or `Z` and `.000Z`, give one identity. Every scalar must be a string, and the expiry must name a timezone.
- **Run lock.** A stale lock is taken over only when the holder probe fails with ESRCH. EPERM, any other probe failure, or a file that names no process refuses. A takeover moves the stale lock aside and checks that the file it moved is still that lock, so two runs racing for one stale lock leave exactly one holder. A run releases only its own lock, and it also releases it on SIGINT and SIGTERM.
- **Intent binding.** The binding is written under a random temporary name, linked into place, and the directory is fsynced. A leftover file from a killed run no longer blocks a later run with the same pid.
