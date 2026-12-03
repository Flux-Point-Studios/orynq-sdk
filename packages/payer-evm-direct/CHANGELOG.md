# @fluxpointstudios/orynq-sdk-payer-evm-direct

## 0.2.2

### Patch Changes

- a3b6890: The `./signers` subpath now resolves. The export map has named
  `dist/signers/index.{js,cjs}` since 0.2.0, but the build produced only the
  package root, so importing
  `@fluxpointstudios/orynq-sdk-payer-evm-direct/signers` failed with
  `ERR_MODULE_NOT_FOUND`, and `ViemSigner`, `EvmKmsSigner` and `KmsSigner` could
  not be reached from npm. The build now emits that entry.
- Updated dependencies [88965ad]
- Updated dependencies [709a96c]
- Updated dependencies [2f9aff4]
  - @fluxpointstudios/orynq-sdk-core@0.5.0

## 0.2.1

### Patch Changes

- Updated dependencies [14bb540]
  - @fluxpointstudios/orynq-sdk-core@0.4.0

## 0.2.0

### Patch Changes

- Updated dependencies [ffa932e]
  - @fluxpointstudios/orynq-sdk-core@0.3.2
