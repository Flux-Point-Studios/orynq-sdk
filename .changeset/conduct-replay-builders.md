---
"@fluxpointstudios/orynq-sdk-midnight-prover": minor
---

`./conduct-replay` now exports what a conduct replay checkpoint is built from, so no caller needs the package's tests:

- `checkKeyedBuild(dir)` refuses a keyed replay build unless its circuits are exactly the replay circuits `circuits/conduct/pins.json` pins and each one's ZKIR has its pinned sha256. It does not check keys; an endorser pins their digest.
- `loadKeyedReplay(dir, pinnedBuild)` runs that check, holds each circuit's binary IR to the pinned `build:conduct` build and returns the generated contract and key material. It no longer takes the pins as an argument. `keyedBuild` turns the result into the `ReplayBuild` that `replayDeployState` deploys.
- `replayDeploy` and `replayCall` build the unproven ledger 9 deploy and step call, `replayLedger` reads a replay's ledger, and `genesisCheckpoint` gives a mandate's first checkpoint.
- `stepOpeningOf` opens a traced guard event as a replay step, and `stepWitnessFunctions` serves its witnesses.

The conduct-v1 README keys the replay into `conduct-keyed/replay`, outside `conduct-managed`, whose source maps the conduct suite reads.
