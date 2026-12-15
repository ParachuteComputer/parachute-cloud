# Vendored: `@openparachute/push`

Copied byte for byte from the Parachute app repository, `packages/push/src/` at commit
`63c48159915daa950b2a59dd960a3e7474bec0a0` (unchanged there since `ec7b329b`). The package is not on npm yet, so
Cloud carries the source. Never edit these files here: change the package upstream, then copy it again and update
the hashes below (`test-bun/push-vendor.test.ts` holds them, and the identity suite runs the package's own vectors
and its `conformance()` runner under workerd, `workers/identity/test/push.test.ts`; the `.d.ts` files in `types/` are generated from `src/` with `tsc -p packages/push --declaration --emitDeclarationOnly --noEmit false --outDir packages/push/types`, and the same test holds them to `src/`).

| file | sha256 |
|---|---|
| bytes.ts | bd3eb00ab1a5ea5d71c5842152a2dda0768c27f9c1523959701edab45a37987d |
| conformance.ts | 1cb33aeb9e71bef06c6c7b6de186dc9d8d2f28b738dd71d42ed8bee8a79eca4f |
| endpoint.ts | f5c8c6769b5c61dd27e8525bac7879d1cda92c35bdc2fde5b7fe03cf57aa1b78 |
| index.ts | 3c5b945c069b498782315d3e3b9665d155b398e07a90a38e6e364c04a3e66d29 |
| post.ts | 5d6356f4b239f7def1d4041a9a6073be241b3e9ef336ee0cd3fbbacad89d8578 |
| seal.ts | db0d357b4b361179cf50a3ce379ff576dd69a55159bb9398b938ce16a4f87bd1 |
| shape.ts | 28aa94157edada3867c83b1899d5960ca8419b4c50e973247430f05e0158f4f4 |
| vapid.ts | 8b6dbf294d5664d61c7d59fe70a2c9e062d3c1ec074690329365e95d1d4ccebd |
