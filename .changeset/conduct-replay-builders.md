---
"@fluxpointstudios/orynq-sdk-midnight-prover": minor
---

`./conduct-replay` now exports what a conduct replay checkpoint is built from, so no caller needs the package's tests:

- `checkKeyedBuild(dir)` refuses a keyed replay build unless its circuits are exactly the replay circuits `circuits/conduct/pins.json` pins, each one's ZKIR and binary IR have their pinned sha256, and its generated contract code (`contract/index.js`, `compiler/contract-info.json`) matches its pins. It does not check keys; an endorser pins their digest.
- `loadKeyedReplay(dir)` reads the build once, runs those checks on the bytes it read, and returns the contract imported from exactly those bytes, with each circuit's key material. It now takes only the keyed build's directory: the pins and the pinned build are no longer arguments. `keyedBuild` turns the result into the `ReplayBuild` that `replayDeployState` deploys.
- `replayDeploy` and `replayCall` build the unproven ledger 9 deploy and step call, `replayLedger` reads a replay's ledger, and `genesisCheckpoint` gives a mandate's first checkpoint.
- `stepOpeningOf` opens a traced guard event as a replay step, and `stepWitnessFunctions` serves its witnesses.

`circuits/conduct/pins.json` now also pins the replay unit's binary IR and generated contract code, which `build:conduct --check` reproduces. The conduct-v1 README keys the replay into `conduct-keyed/replay`, outside `conduct-managed`, whose source maps the conduct suite reads.
