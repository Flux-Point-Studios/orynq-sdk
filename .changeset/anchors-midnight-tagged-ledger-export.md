---
"@fluxpointstudios/orynq-sdk-anchors-midnight": minor
---

Export `taggedLedger(bytes, kind)`: the ledger (8 for `transaction[v9]` and
`contract-state[v6]`, 9 for `transaction[v12]` and `contract-state[v8]`) that a
serialized transaction or contract state's own header tag names, refusing any
other tag.
