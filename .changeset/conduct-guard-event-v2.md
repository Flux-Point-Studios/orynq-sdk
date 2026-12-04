---
"@fluxpointstudios/orynq-sdk-conduct": minor
---

`MandateGuard` takes an optional `eventVersion: 2`, which writes `orynq.conduct.guard.v2` events: every decimal at 20 digits, the asset as `assetDigestHex(asset)` (domain `orynq:conduct:asset:v1|`), the counterparty or destination as its allowlist leaf, and a fixed-width action digest, `actionDigestV2Hex` (domain `orynq:conduct:guard:action:v2`). `docs/guard-event-v2.cddl` specifies the encoding. A guard writes v1 unless it names 2, and v1 bytes are unchanged.

Each type string binds one encoding: an event of a v2 type carrying a v1 action digest, or the reverse, is refused, and a guard restores only from a history of its own version. `processTraceSink` rejects a v2 event recorded after any event other than the same mandate's previous v2 guard event, so a v2 guard run is one process trace of that mandate's guard events alone. New exports: `GUARD_EVENT_V2_CUSTOM_KIND`, `ASSET_DIGEST_DOMAIN`, `ACTION_DIGEST_V2_DOMAIN`, `assetDigestHex`, `actionDigestV2Hex` and the `GuardEventVersion` type.
