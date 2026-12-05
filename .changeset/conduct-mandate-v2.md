---
"@fluxpointstudios/orynq-sdk-conduct": minor
---

Mandate v2: `MandateV2` adds `counterpartyAllowlistRootV2` and `egressAllowlistRootV2` to a v1 mandate, the roots of its v2 allowlist trees (`buildAllowlistRootV2`, over each member's leaf wrapped by `allowlistLeafV2` under `orynq:conduct:allowlist-leaf:v2`). `issueMandateV2` computes them from the lists the v1 roots commit and refuses other lists; `checkMandateV2Lists` and `validateMandateV2` check a v2 mandate; `mandateCommitmentV2` is its commitment under `orynq:conduct:mandate:v2|`, over the v1 CBOR and both v2 roots. v1 mandates, their CBOR and their commitment are unchanged.
