# Offline validation schemas

Retrieved 2026-10-20. Files are vendored verbatim; the docs validator remaps references in memory only. No downloads occur during generation, check or build.

| File | Upstream | SHA-256 |
| --- | --- | --- |
| openrpc-meta-schema.json | [OpenRPC meta-schema release 1.14.9](https://github.com/open-rpc/meta-schema/releases/download/1.14.9/open-rpc-meta-schema.json), released artifact supporting OpenRPC 1.3.2 | `e5f534fb0dd9dd3598d26414e278a8c96e923ee7b54bef7009c499f4c71d0f82` |
| json-schema-meta.json | [JSON Schema Tools meta-schema](https://meta.json-schema.tools/), the schema referenced by that OpenRPC artifact, pinned here by hash | `c60549433ca5726bb3ff8959bbcdb3013b6b17fd8c3f99ae0c9604088c714738` |

Both upstream projects use Apache-2.0. Copies are in `LICENSE-openrpc` and `LICENSE-json-schema`, from their respective upstream `LICENSE.md` files. These licenses cover the vendored material, not the CC0-1.0/MIT grants for original RWP material.

The OpenRPC release version (1.14.9), OpenRPC document version (1.3.2), RWP specification version (1.0.0), and API major (1) are different identifiers. Do not replace the released meta-schema with upstream `schema.json`: that development source has a generated-field placeholder instead of the released OpenRPC version enum.

Validation reuses `next/dist/compiled/schema-utils3` (Ajv) from the project's locked Next.js dependency. This is an internal dependency path, so an eventual Next upgrade must run the schema validation and negative probes. No additional package or lockfile change is needed.
