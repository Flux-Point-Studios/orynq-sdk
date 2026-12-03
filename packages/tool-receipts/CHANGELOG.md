# @fluxpointstudios/orynq-sdk-tool-receipts

## 0.2.3

### Patch Changes

- 6cc33f8: A receipt scheme registered through `verifiers` can now verify. The response
  commitment came only from the built-in scheme table, so every other scheme
  ended in `response-not-bound` even when its signature covered the response. A
  `ToolReceiptSchemeVerifier` may now carry its own `responseCommitment`, which is
  compared against `response.hash` the way the built-in commitments are. A custom
  scheme without one still fails with `response-not-bound`, and the built-in
  schemes are unchanged.

  The verifier for a receipt's scheme and its `responseCommitment` are both read
  only as own properties, so a polluted `Object.prototype` can supply neither. A
  receipt whose scheme names an `Object.prototype` member (`constructor`,
  `toString`, ...) now fails with "no verifier registered" instead of being
  dispatched to that member.

- Updated dependencies [88965ad]
- Updated dependencies [709a96c]
- Updated dependencies [2f9aff4]
  - @fluxpointstudios/orynq-sdk-core@0.5.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.1

## 0.2.2

### Patch Changes

- Updated dependencies [14bb540]
- Updated dependencies [14bb540]
- Updated dependencies [ab2e261]
  - @fluxpointstudios/orynq-sdk-core@0.4.0
  - @fluxpointstudios/orynq-sdk-process-trace@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [ffa932e]
  - @fluxpointstudios/orynq-sdk-core@0.3.2
  - @fluxpointstudios/orynq-sdk-process-trace@0.3.1

## 0.2.0

### Minor Changes

- 48f2049: Add verifiable tool-call receipts (#60) so a trace can prove "the tool actually
  returned this response", not just "the agent says it did".

  - New `tool-receipt` event kind in process-trace.
  - New package `@fluxpointstudios/orynq-sdk-tool-receipts` with verifiers for RFC
    9421 HTTP Message Signatures, Stripe/GitHub webhook signatures, and generic JWS;
    `verifyToolReceipts()` + a `verifyTrace()` wrapper that folds receipt checks into
    `verifyBundle()` (`checks.toolReceiptsValid`).
  - `addToolReceipt()` / `hashToolPayload()` recording helpers.
  - `createSigningProxy()` — the "anti-lie" pattern for wrapping tools that don't
    sign their responses natively (see `docs/anti-lie-tool-receipts.md`).
  - The `trace_summary` MCP tool surfaces tool receipts distinctly.

  Additive — existing API is unchanged.

### Patch Changes

- Updated dependencies [48f2049]
- Updated dependencies [48f2049]
- Updated dependencies [2efef73]
- Updated dependencies [48f2049]
  - @fluxpointstudios/orynq-sdk-process-trace@0.3.0
