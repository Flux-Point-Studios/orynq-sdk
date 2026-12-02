---
"@fluxpointstudios/orynq-sdk-anchors-midnight": minor
---

`oneamEndpoints(network, sessionFile)` points `midnightSource` at 1AM's Midnight
node and indexer (`api.1am.xyz`, `api-preprod.1am.xyz`), with a wallet session
read from an owner-only file holding exactly
`{"format":"orynq-oneam-read-session/v1","token":"<uuid>"}` and sent only as the
`X-Session-Token` header. A file holding anything else is refused, and no error
carries the token.

`ScaleReader`, the strict SCALE reader, is exported.
