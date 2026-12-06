# Preprod rehearsal

The rehearsal runs this package against Midnight preprod with test tokens, and never touches
mainnet: it deploys the registry, writes kind-1 and kind-2 anchors, lands two anchors from two
wallets in one block, has the node refuse three maintenance updates, kills the submitter around
a broadcast, and rotates and revokes an author key. A separate process then verifies every
anchor with the packed verify package, and the evidence gate (`gate.mjs`) decides what the
evidence pack may claim.

It lives here, not under `scripts/`, because it drives this package's own API
(`registryDeployer`, `registryOperator`, `openWallet`, `nodeRefusal`) from `../src`, so a change
to the submitter and to the rehearsal that proves it land in one diff. Its offline tests need
Node 24 for `node:sqlite`, and the Woodpecker `midnight-submit` step runs them on Node 24 over
build-test's install; the repository-wide suite also supports Node 20, so it leaves them out. The
package publishes only `dist`, so nothing here ships.

## Files

| File | Role |
|---|---|
| `bundles.ts` | Traces the real, read-only processes whose bundles the anchors commit to (`bundles/`, git-ignored), each same-block round's pair included. |
| `endpoints.ts` | Default reads and writes through Blockfrost preprod; wallet sync uses Midnight's hosted indexer. Optional `REHEARSAL_PUBLIC_PREPROD_WS=1` uses the public hosted preprod path, with same-socket chain/genesis/runtime pins before a WebSocket submission. `record-golden.ts` uses the same selected source. |
| `tooling.ts` | Refuses uncommitted tracked or untracked submitter/verifier sources and records the same Git revision for tracing, every phase, signing, crash steps, verification and composition. Pins versions from installed dependencies and the checked-in compiler installer. |
| `submission-verification.ts` | Keeps one journal per author across fee wallets and crash phases. Runs the real consensus verifier using the exact deployed preprod registry and an independently reviewed preprod author/checkpoint policy signed under the shipped roots. Missing onboarding fails closed; test fixtures cannot bootstrap live trust. |
| `evidence-integrity.mjs` | Compares every installed verify-package file with the saved tarball and rejects missing/extra/changed files, links and unsafe archive paths. Composition rechecks the saved tarball and installed-tree fingerprint. |
| `run.ts` | The phases `chain funding deploy kind1 kind2 sameblock negatives rotation`. Records everything public in `evidence/raw.json` (git-ignored). `funding` records each wallet's first funding once and waits, every run, until each wallet can spend DUST. `deploy` resumes the deploy its journal still holds (`registryDeployer.journalled`) instead of preparing another, and saves the landing before it reads the wallet's balance. A node negative counts as refused only on the node's own JSON-RPC answer (`nodeRefusal`), and a recorded case is never sent again. The node's refusal of an anchor's bytes goes into `anchorRefusals` (label, transaction hash, the node's code and data, time) before the error leaves the phase, and each landed anchor records when it was recorded (`recordedAt`). Each wallet saves its sync state once it has synced and again at close, and `stateSaves` records every outcome: a save that fails fails no phase, and the next run resyncs from the last good save. |
| `crash.ts` | One crash-window step per process: `kill-before`, `kill-after` (SIGKILL) and `recover`. A recovery ends with a `closed` line recording what saving the wallet's state did. |
| `docs.ts` | Emits stable author-only policy drafts, then signs through the guarded policy CLI only against an owner-only external map of all three exact reviewed SHA-256 values. Drill documents contain no consensus checkpoints. |
| `rehearse.sh` | All of the above in order, at nice 19; the crash drill runs once. |
| `verify-all.mjs` | Verifies every recorded anchor, the rotation matrix, twelve verifier negatives and the absence of every refused maintenance transaction through Blockfrost, and opens the forged KNOWN_AUTHORS documents, from a consumer directory into which npm installed the packed verify package. It exits 1 on any gate failure. |
| `gate.mjs` | The claims the pack may make, from what was recorded and what the verifier returned. Each maintenance update counts as refused only on the node's answer 1010 Invalid Transaction with the maintenance authority's own custom code, and each forged document only on the verify package's answer from the check it targets (below). The deploy the pack describes must be the one that landed: a prepared record whose transaction hash or address differs, such as a prepare a later run abandoned, fails the gate. A recorded refusal of an anchor's bytes (`anchorRefusals`) passes only when a later transaction for the same label landed: the anchor recorded under the label is another transaction, recorded after the refusal. |
| `compose.ts` | Writes the pack only when the gate passes, every journal's landed transactions match the recorded anchors, every kind-2 opening recomputes the commitment the verifier read, and the privacy scan finds no window of any secret. It discloses every crash-drill attempt archived as aborted (runbook, step 2), and writes no pack when `gate.mjs` (`abortedDrills`) refuses one, and carries every refusal of an anchor's bytes the gate accepted (`anchorRefusals`) beside the transaction that later landed for its label. |
| `finish.sh` | `verify-all.mjs` from `$CONSUMER`, then `compose.ts`. |
| `record-golden.ts` | Records the verifier's reads of three real anchors as the fixture the anchors-midnight suite replays (`src/__tests__/fixtures/preprod-rehearsal.json`). |
| `wallets.json` | The public addresses of preprod wallets A and B. `openWallet` refuses a mnemonic that derives anything else. |
| `conduct-preprod.ts` | The PoAC rehearsal: `run` issues a synthetic mandate and enforces three guarded synthetic payments through `MandateGuard` and one process trace (two approved, the third denied over the cap). The approved intent's transactions set the height the run reaches. To height 0 it deploys the conduct replay checkpoint pinning the first payment's rolling root and sends its `st_pa` step proof. To height 1 it then deploys a second checkpoint that follows the first from its end cursor as the node holds it, pinning the other two roots, and sends their `st_pa` and `st_pd4` (the denial) step proofs. Each deploy is `replayDeployState(9, …)`, main's constructor with the checkpoint's height, predecessor root and start cursor. Each proof is a ledger 9 proof at k=17. Every transaction, new or resumed from the journal: is checked against the approved intent (payer, fee cap, expiry, the replay's verifier key hashes, preprod genesis); is accepted by `validateOnNode` as it is and, at the same block, refused as a proof that does not verify (`Custom error: 115`) with one proof bit flipped; has its recovery files written before it leaves (stale ones refused before any fee is paid); and is sent at most once through `confirmedSends` and the write-ahead journal, reading and writing through 1AM. A resumed deploy must derive the same state again. Each completed checkpoint is held to what its steps leave on the node and recorded once as `checkpoint-h<height>.json` in `--out`. `recover`, in a fresh process, returns every receipt from the reopened journal with `recoverJournalledReceipt`, each authenticated by `verifyFinalizedTransaction` under a signed preprod checkpoint policy. It loads the keyed replay build from midnight-prover's `conduct-keyed/replay` with `loadKeyedReplay` (`@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay`), which refuses a build whose ZKIR, binary IR or generated contract code differs from midnight-prover's pins and runs only the contract code it verified. The mandate, the payments and their timestamps are synthetic: the replay profiles open one-digit timestamps only. |
| `conduct-step.ts` | The PoAC rehearsal's synthetic mandate (USD capped at 9 per 4-second window, three counterparties, three egress destinations), its payments (midnight-prover's `cumulative` replay case: 4 USD at 2 and 5 at 3 approved, 1 more at 3 denied with verdict 4), each enforced by one fresh `MandateGuard` whose sink records it in one process trace and opened as a replay step with midnight-prover's `stepOpeningOf`, and the checkpoints that pin them: `rehearsalCheckpoint` (preprod, provider `orynq-conduct-rehearsal`, no measurement) and `followingCheckpoint` (the next height, from the previous checkpoint's root and end cursor). `test/conduct-step.test.ts` holds the steps' statements to the guard's record and the height 1 checkpoint to `conductCheckpointFollows`. |
| `lock.ts` | The rehearsal's approval and exclusion. `readIntent` reads the approved intent. Every scalar must be a string and the expiry an ISO 8601 time with a timezone. The transactions must be one of `REHEARSAL_PLANS` (height 0: one deploy and one step; height 1: two deploys and three steps). Its identity is the sha256 of its normalised values: the fee cap as DUST (`"1"` and `"1.0"` agree), the expiry as an instant (`Z` and `.000Z` agree), hex in lower case. `runLock` allows one run at a time: a file naming the process, written under a random name and linked into place. A stale lock is taken over only when its holder's probe fails with ESRCH (EPERM, any other failure or a file naming no process refuses), by moving it aside and checking that what moved is still that lock; a run that took it over in between gets its lock back. The release removes only the run's own lock, and also runs on SIGINT and SIGTERM. `bindIntent` (over `recordOnce`) records once that an approved intent covers one mandate and output directory: written under a random name, linked into place, the directory fsynced. `test/lock.test.ts` holds these behaviours, and `test/lock-mutants.test.ts` kills a takeover without the recheck, a release of another run's lock and an identity over the file's text, with the source as the control. |

## The node's refusals

The registry's maintenance authority has no committee and threshold 1, so midnight-node's ledger
refuses each update with its own custom code, which Substrate's author RPC reports as error 1010
Invalid Transaction with data `Custom error: N`:

| Case (`run.ts`) | The only refusal that counts |
|---|---|
| `ReplaceAuthority, unsigned` | `Custom error: 136` (ThresholdMissed) |
| `VerifierKeyRemove(anchor), signed by a stranger at index 0` | `Custom error: 134` (KeyNotInCommittee) |
| `VerifierKeyInsert(rewrite), signed by a stranger at index 0` | `Custom error: 134` (KeyNotInCommittee) |

Any other answer fails the gate, 1010 included: `Custom error: 110` (VerifierKeyNotSet), `138`
(BalanceCheckOverspend) and `170` (InvalidDustSpendProof) come from other guards, `196`
(DustDoubleSpend) from the application stage, which runs only after the authority check has
passed, and `Transaction is outdated` marks a stale transaction. `run.ts` builds exactly the cases `gate.mjs` names, which the
type check enforces, and the pack prints each code with its name.

A positive control is planned for the preprod run and has not run. Deploy a control contract, the
registry's initial state with threshold 0 instead of 1, through a deploy path of its own (since
`registryDeployer` builds only the registry), then send it the same three updates unsigned, each
with the counter the previous one left. The node should accept and land all three, which shows the
construction, the fee payment and the framing reach the authority check, so the registry's
refusals come from its authority alone. It costs one deploy and three updates in DUST, and the
gate does not require it yet.

## Forged KNOWN_AUTHORS documents

The verify package refuses each failed check on a signed document with its own message:
`the known-authors document carries no signature by a trust root` when no signature names a
trust root, `... signature by a trust root is not 64 bytes of lowercase hex` when every
trust-root signature is malformed, and `... signature by a trust root does not verify` only
after Ed25519 verification failed for every well-formed trust-root signature. `verify-all.mjs`
opens four documents that `gate.mjs` (`forgeKnownAuthors`) builds from serial 3 with every author
window reopened:

| Document | The only answer that counts |
|---|---|
| under the trust root's signature on serial 3 | `does not verify` |
| signed by a fresh stranger key, under the trust root's key | `does not verify` |
| signed by the stranger, under the stranger's key | `carries no signature by a trust root` |
| positive control: the same, with the stranger as trust root | opened |

The control shows the reopened document is well-formed, so the first two fail at the signature
alone. `test/forgeries.test.ts` opens all four with the package's own source, with Ed25519
verification on and, through a mock, skipped: skipped, the first two open. A stranger's key
beside the root's real signature tests nothing of the kind: the allow-list refuses it whether or
not signatures are verified, so the gate never counts that answer for a forgery under the trust
root's key.

## What each statement rests on

`compose.ts` builds every statement from the gate's facts, after its own opening check, and
`test/compose.test.ts` asserts the honest pack's statements word for word. A fact the rehearsal
recorded (`raw.json`, the crash log, the journals) is the writer's own record; a fact from
`verified.json` comes from the packed verify package reading through Blockfrost.

| # | Statement | Fact | Check | Test that fails without it |
|---|---|---|---|---|
| 1 | All N anchors outside the rotation drill, N distinct transactions (kind 1 and kind 2 counts), the crash-drill anchors and the same-block pair among them, valid at consensus-verified, each with the commitment the rehearsal recorded | `raw.anchors`; `verified.anchors[name]` status, assurance, txHash, commitment | `judge`: one name per txHash, kind 1 or 2, `valid` at `consensus-verified`, the verifier's txHash and commitment equal the recorded ones, at least 10 kind 1 and 2 kind 2, each crash window's anchor and the pair among the recorded anchors | gate.test `every anchor the rehearsal wrote is verified` |
| 2 | The verifier ran in `verify-all.mjs`, importing only Node built-ins, `gate.mjs` and the verify package, reading through Blockfrost preprod, with the package npm installed from the named tarball (its sha256), whose integrity still matched npm's record | `verified.package` (resolved, integrity, sha256); `verify-all.mjs` itself | `verify-all.mjs` refuses, before loading the package, one that resolves outside its own `node_modules`, has no entry in its `package-lock.json`, was installed from anything but a `file:*.tgz` beside it, or whose tarball no longer has the recorded sha512; `judge` requires `verified.package` to name such a tarball | verify-all.test `refuses, before loading it, ...`, `records the tarball ...`, `imports nothing but ...`, `... through Blockfrost preprod alone` (the stand-in records the source of every call); gate.test `the verify package` |
| 3 | Every transaction the journals recorded as landed, but the registry deploy, is a recorded anchor, and every recorded anchor is in a journal as landed | landed rows of `~/.secrets/orynq-midnight-preprod/journal-*.sqlite`; `raw.anchors` | `unrecordedAnchors`, run by `compose.ts` | gate.test `closes 'every anchor' over the journals`; compose.test `refuses when a journal saw an anchor land ...` |
| 3a | Only when run.ts recorded a refusal: the node refused N anchor transactions at submission (label, transaction hash, code and data, time), and a later transaction for each label landed, the anchor the pack records and the verifier checked for it | `raw.anchorRefusals`, written by `run.ts` from the node's JSON-RPC answer (`nodeRefusal`) before the error leaves the phase; each anchor's `txHash` and `recordedAt` | `anchorRefusals`, run by `judge`: every refusal names a label, a 64-hex transaction, an integer code and a time, and the anchor recorded under its label is another transaction recorded after it; the anchor's verdict is statement 1's or 5's | gate.test `anchor transactions the node refused`; compose.test `an anchor transaction the node refused`; run.test `records the node's refusal of an anchor's bytes ...` |
| 4 | The rehearsal submitted the pair from wallets A and B in round R, and the verifier places both in block H (hash) | `raw.sameBlock.coLanded` and each anchor's `wallet` (the rehearsal's record: DUST spends are shielded, so no chain read shows the payer); `verified.anchors[name].block` | `judge`: two wallets, both recorded at H, both valid, and the verifier's block for each is H with one hash | gate.test `refuses a same-block pair ...` (both) |
| 5 | The four rotation anchors gave the expected verdict under each document set | `verified.rotation[set][label]`; `raw.rotation.keys`; each anchor's author and height | `judge`: `ROTATION_EXPECTED` per set, valid only at consensus-verified, relay-1 wrote the first two and relay-2 the last two, in increasing blocks | gate.test `the rotation drill` |
| 6 | The verify package answered each forged document as the gate requires; Ed25519 verification refused both forgeries under the trust root's key; the same document opened under the stranger as trust root | `verified.forgedDocuments[name].outcome` | `judge`: each answer exactly as the table above, none missing, none unknown | forgeries.test; gate.test `forged KNOWN_AUTHORS documents ...`; verify-all.test `forges serial 3 three ways ...`; anchors-midnight known-authors.test |
| 7 | Blockfrost's preprod node answered each maintenance transaction with 1010 "Invalid Transaction" and the authority's own code; Blockfrost's indexer, asked by the rehearsal and by the verifier, lists none of them; the registry state Blockfrost's node reported afterwards passes the immutability check | `raw.negatives[name]`: the refusal `nodeRefusal` took from the node's JSON-RPC error, which Blockfrost relays as the node gave it (no one but the submitter sees a refusal), and `onChain` from Blockfrost's indexer; `verified.refusedTransactions[name]`; `raw.negativesAfter`, which `run.ts` writes only after `assertRegistryState` passes | `judge`: code 1010, message `Invalid Transaction`, data the case's own code (`NODE_NEGATIVES`), `onChain` 0, Blockfrost's answer for that txHash `invalid` with `indexer: the indexer knows no transaction ...`, `registryStillImmutable` | gate.test `the node-enforced negatives ...`; compose.test `refuses review2's pack ...`; verify-all.test `asks Blockfrost for every transaction the node refused ...` |
| 8 | The crash drill killed the submitter with SIGKILL (exit 137) before the bytes went to the node and after the node accepted them; each restart landed exactly the journalled transaction | `crash.log` (`crash.ts`), `crash.log.status` (`rehearse.sh`) | `judge`: per `CRASH_WINDOWS`, one kill step in the window's mode logging the window's words (`crash.ts` takes them from the same table and refuses any other label and mode), exits 137 and 0, a pending row at death, one landing of that txHash with one landed row, a resend only for `kill-before`, the anchor among the recorded | gate.test `the journal crash drill` |
| 8a | Only when an attempt was archived as aborted: N earlier attempts aborted before any kill point, disclosed with each archived file's sha256, which the archive's manifest records; for each, its steps' exit codes, none at a kill point, and no journal row in any event it logged | `evidence/crash-drill-aborted-N/`: `crash.log`, `crash.log.status`, `crash.err`, `MANIFEST.sha256`, `README.md` | `abortedDrills`, run by `compose.ts`: archives named `crash-drill-aborted-N` and numbered 1 to N; a manifest in `sha256sum`'s format listing exactly the three files; each file with the sha256 the manifest records and no other file archived; no `kill-*` event; every logged event a recovery whose journal rows are `[]`; every step one of the drill's, exiting neither 0 nor 137; a README.md that opens with a paragraph. The fresh drill still passes statement 8's checks | gate.test `aborted crash-drill attempts`; compose.test `a crash drill that aborted before any kill point`; finish.test `carries a crash drill that aborted ...` |
| 9 | Each verifier negative returned its expected status from its expected check | `verified.negatives` | `judge`: `VERIFIER_NEGATIVES` status and failing check | gate.test `the verifier negatives` |
| 10 | The private receipts hold an opening for each kind-2 anchor, each recomputing the commitment the verifier read; none is in the pack | `receipts.json` (0600); `verified.anchors[name].commitment` | `compose.ts`: an opening per kind-2 txHash whose `hidingCommitment(hiddenDigest(opening, attribute), salt)` equals the verifier's commitment; the scan finds no 8-byte window of any secret or opening field, and finds salts and root hashes in the receipts and attributes in the pack | compose.test `refuses a kind-2 opening ...`, `writes nothing when the privacy scan finds a secret ...` |
| 11 | The documents are signed by trust root R, not among the trust roots the verify package ships, and each names only preprod | `verified.trustRoot`, `verified.shippedTrustRoots` (the package's `KNOWN_AUTHORS_TRUST_ROOTS`), `verified.knownAuthorsDocuments` | `judge`: R not shipped; three documents, each naming `preprod` alone | gate.test `the drill's trust root` |

The pack's scope is every write recorded in this rehearsal. The writer, verifier and composer
must name one clean committed tooling revision; older evidence cannot be resumed after a source
change. The gate binds same-block and rotation claims to verified heights and hashes, requires
real non-null commitments, reopens the published signed documents, reconstructs each forgery,
and decodes each refused maintenance transaction to its exact hash, operation and deployed address.
It records the actual negative source operator; a public hosted refusal cannot count as a
Blockfrost refusal. A separate verifier process using the same provider is a separate execution,
not an independent infrastructure provider. The node's checked block inclusion and GRANDPA
proof establish the positive consensus claims. The negative absence checks remain observations
of Blockfrost's indexer, and the pack says so.

The pack does not establish which wallet paid beyond the rehearsal's record, how or when a
trust-root key was made, or what an aborted attempt's README.md says: the first paragraph is
carried as the operator's statement. Missing deploy measurements are explicitly marked absent
when a later process resumed the journalled bytes. Privacy scanning includes both wallet
mnemonic entropies, the Blockfrost project id, author keys, salt key, the private drill policy root,
and every kind-2 opening. Eight-byte source windows are encoded for scanning, avoiding shorter
hexadecimal windows that collide with public data.

## Tests

`pnpm test` in the package runs `test/` (the gate, `verify-all.mjs`, `compose.ts` and `finish.sh`
end to end over a synthetic rehearsal, a stand-in verify package and a fake `HOME` with 0600
secrets and SQLite journals, and `run.ts deploy` and `run.ts kind1` in their own processes over
the package's `test/offline.ts`, the submit package with its wallet, prover and chain replaced,
failing one run at a chosen step and checking the next run finishes the same deploy, or records
the node's refusal of an anchor that a later run lands). The synthetic KNOWN_AUTHORS documents carry real
Ed25519 signatures, and the stand-in verify package runs the real KNOWN_AUTHORS code from
`../../anchors-midnight/dist`, so the anchors-midnight build must be current (CI builds it
first). `pnpm typecheck` covers the scripts too. CI never runs a network step. A step that did
not run, or failed, leaves a hole the gate refuses (a missing anchor record, crash log, node
refusal or verifier verdict), and no pack is written.

## Runbook

Everything below runs on the operator host, from this directory, with Node 24 and the workspace
installed and built (`pnpm install && pnpm build` at the root).

### 0. What must already be in place

- `~/.secrets/orynq-midnight-preprod/` (0700) with `wallet-a.mnemonic`, `wallet-b.mnemonic`,
  `author-relay.key` and `salt.key` (0600), made with `../scripts/keys.ts`. The rehearsal adds
  `known-authors-root.seed`, `receipts.json`, the journals and the wallet
  state there. None of them is ever printed.
- `~/.secrets/blockfrost-midnight-preprod.project_id` (0600): default reads/writes and the
  separate pack verifier use Blockfrost preprod.
- Create `author-relay-2.key` before onboarding. Owner-only
  `~/.secrets/orynq-midnight-preprod/submission-known-authors.json` must contain a nonempty list
  of signed KNOWN_AUTHORS envelopes under the shipped trust roots, with both
  rehearsal authors valid from the deployed registry height and a reviewed preprod checkpoint.
  Preserve the shipped mainnet checkpoint history in each global policy update; this helper
  consumes only the preprod section and refuses mainnet requests.
  The current shipped preprod checkpoint list is empty: a trust-root holder must independently
  review and sign this onboarding policy before live anchor phases can succeed. Do not substitute
  `src/__tests__/fixtures` checkpoints, an unsigned input or a newly generated trust root.
- `tools/compactc/install.sh ~/.cache/orynq-midnight/compactc ~/.cache/orynq-midnight/zk`: the
  compiler and the pinned ZK material the prover reads.
- Saved wallet state in `~/.secrets/orynq-midnight-preprod/state/`. The wallets sync from
  Midnight's hosted indexer, the one their saved state was synced from: restoring it takes about
  four minutes per wallet. Blockfrost's indexer numbers its events differently, so against
  Blockfrost, or without saved state, each wallet resyncs from genesis, about two hours of CPU.
  A save that fails leaves the file at its last good save (`raw.json`'s `stateSaves` records it),
  and the next run restores that save and replays the events since.

### 1. Faucet

The faucet sits behind a Cloudflare Turnstile captcha, so a person does this step. At
<https://faucet.preprod.midnight.network/>, request tNIGHT for each wallet's unshielded address
(the faucet refuses the shielded and DUST forms):

| Wallet | Role | Unshielded address |
|---|---|---|
| A | registry deployer and anchor fee payer | `mn_addr_preprod18hnkqxax2qyjrkm8ats9dkmr9vlwh0v6mvtfhtt4t5tvzq5t4l7sc2xpu6` |
| B | second fee payer for the same-block test | `mn_addr_preprod1jyy8gesdrewxa9sz6ujm63wx4w390psjtce9ueq5ps3u3hy5077s2859zm` |

These are the preprod addresses in the operator's public record, `orynq-midnight-public.json`,
copied into `wallets.json`.

### 2. Rehearse

Commit all tooling changes before generating bundles or recording evidence. All phases must
run at that exact revision; archive older evidence before a new rehearsal. The verifier rejects
`NODE_OPTIONS` preloads and runtime arguments before importing the package, and `finish.sh`
starts both verification and composition with `NODE_OPTIONS` removed. It also saves the verified
tarball beside the evidence for composition's second integrity check.

```
./rehearse.sh
```

After the rotation phases, the first `docs.ts` invocation emits three unsigned drafts and stops.
Independently review each `evidence/known-authors/doc-N.json` (authors, height windows and empty
checkpoint lists). Record their reviewed SHA-256 values in owner-only
`~/.secrets/orynq-midnight-preprod/known-authors-reviewed.json`, an object with exactly keys
`"1"`, `"2"`, `"3"` and their reviewed digest strings. Rerun `docs.ts` to sign; changed or missing
digests fail before signing. The issuance time remains stable across the review round trip.
The packed verifier receives consensus checkpoints separately from the shipped-root-approved
submission policy and refuses any checkpoint introduced by the fresh drill root.

For large preprod transactions that exceed a provider's request limit, set
`REHEARSAL_PUBLIC_PREPROD_WS=1` when running positive phases. This credential-free path checks
the public node's preprod name, genesis and known runtime on the very socket that submits the
exact bytes. Acceptance only acknowledges delivery; the real verifier still authenticates
the landed anchor. Run `chain` and `negatives` with the default Blockfrost source before
finishing the pack: its required Blockfrost refusal claims cannot be supplied by hosted-node
responses. No endpoint in this mode targets mainnet.

The `funding` phase registers each wallet's NIGHT for DUST generation and waits until each holds
more than 1 DUST it can spend. Every phase resumes from `evidence/raw.json`, so a rerun after an
interruption finishes what is missing. A rerun keeps the first funding record, the registration
the verifier reads among it. The DUST of bytes the node refused at their first delivery, such as
each maintenance update in `negatives`, comes back to its wallet at once. A DUST coin spent by
bytes that may have reached a node and never landed comes back only after the ledger's grace
period (about three hours on preprod), so a rerun soon after such a failure waits in `funding`
until then. A registry deploy journalled earlier that the chain
has carried past its TTL unseen is settled as failed, and `deploy` prepares new bytes. One the
chain has not ruled out, landed or still pending, is resumed from the journal's bytes: `deploy`
sends those same bytes again only if no broadcast of them ever returned and their TTL has not
passed, waits for them, and records them as the prepared deploy (bytes past their TTL that the
chain then retires fail the run as expired, and the next run prepares new ones), so a run that
failed between the broadcast and the readback leaves the next run that deploy to finish, never a
second one. The crash drill runs once: a second pass would add to its log, and the gate would
refuse the pack.

A drill can abort before any kill point, as when wallet A cannot pay a fee: every step exits
non-zero, no kill step logs, and every restart finds the crash journal empty. `rehearse.sh` runs
no drill while `evidence/crash.log.status` exists, so archive the attempt's three files
unmodified, with their sha256 and a `README.md` whose first paragraph says what happened, under
the next unused number, and rerun:

```
a=evidence/crash-drill-aborted-1   # the next unused number
mkdir "$a"
mv evidence/crash.log evidence/crash.log.status evidence/crash.err "$a/"
(cd "$a" && sha256sum crash.log crash.log.status crash.err > MANIFEST.sha256)
"$EDITOR" "$a/README.md"
./rehearse.sh
```

The pack discloses every archive in `journalCrashDrill.abortedAttempts`: each file's sha256, the
steps, the log, Node's error headlines from `crash.err` (at most five distinct lines, every path
replaced) and the README's first paragraph, with statement 8a. No pack is written when an archived
file no longer has the sha256 its manifest records, the archive holds a file its manifest does not
list, the numbers skip one, or the attempt reached a kill point (a kill step logged, a restart
found a journal row, or a step exited 0 or 137): an attempt that reached a kill point is a pass of
the drill, not an abort, and the drill runs once. The fresh drill must pass every check of its own.

If a failed attempt reached a kill point, retain its logs and canonical journals unchanged and
reconcile the pending bytes before further submissions. It cannot be relabelled an aborted
attempt or reset by deleting a journal. To start a new drill, archive its evidence and begin a
fresh rehearsal with fresh author keys and a separate private namespace, leaving the old bound
journals at their canonical paths. Funded wallet state can be restored in that namespace after
the old attempt's DUST is available; new signed author onboarding and new reviewed draft hashes
are required. The pack describes the new rehearsal, not a rewritten earlier crash window.

### 3. The consumer

The verifier runs from a directory outside the repository into which only the packed verify
package is installed, from the same commit:

```
C=$(mktemp -d "$HOME/.cache/orynq-midnight/consumer.XXXXXX")
pnpm --filter @fluxpointstudios/orynq-sdk-anchors-midnight build
(cd ../../anchors-midnight && pnpm pack --pack-destination "$C")
(cd "$C" && npm init -y >/dev/null && npm install ./fluxpointstudios-orynq-sdk-anchors-midnight-*.tgz)
sha256sum "$C"/*.tgz
```

Keep the tarball and npm's `package-lock.json` in `$C`. `verify-all.mjs` refuses, before loading
it, a verify package that resolves anywhere but that directory's own `node_modules` (such as a
link to the source tree), one the lock does not record as installed from a tarball in that
directory, and one whose tarball no longer has the integrity npm recorded. The pack records the
tarball's name and sha256.

### 4. Verify and compose

```
CONSUMER=$C ./finish.sh ~/orynq-midnight-preprod-evidence.json
```

`verify-all.mjs` prints one line per verdict and a `GATE:` line per claim it cannot establish;
its full output stays in `evidence/verified.json`. `compose.ts` then judges again, checks the
journals and scans the pack before writing it.

### 5. The evidence pack

`orynq-midnight-evidence/v1`: the commit, the chain, the pins, the wallets' public addresses, the
registry deploy and its readback, every anchor with its verifier verdict, timing and fee, the
same-block pair, the node's refusals with Blockfrost's answer for each, the KNOWN_AUTHORS drill
with its verdict matrix and the forged documents, the crash drill's log and every attempt
archived as aborted, the verifier negatives, the verify package's install record, the
measurements, the statements mapped above, and the privacy scan. Kind-2 openings and every key
stay on the operator host.

After the pack, `node --import tsx record-golden.ts ../../anchors-midnight/src/__tests__/fixtures/preprod-rehearsal.json`
records the golden fixture that anchors-midnight's `verify.test.ts` replays: the verifier must
reach the recorded verdict, check for check, from the recorded reads alone.
