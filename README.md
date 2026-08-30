# Agent Worker

Open-source build and verification tooling for self-contained Agent runtimes used by Hedgehog Gateway.

The first supported runtime bundles Qoder Agent SDK `1.0.30`, Qoder Worker `1.1.35`, and fixed production dependencies for:

- `darwin-arm64`
- `darwin-x64`
- `linux-arm64`
- `linux-x64`
- `win32-x64`

Published binaries are available from the [Qoder Runtime release](https://github.com/hedgehog-finance/agent-worker/releases/tag/qoder-runtime-v1.0.30-worker-1.1.35).

## Scope and licensing

The repository MIT license applies only to Hedgehog-owned scripts, workflows, and documentation.

Qoder SDK, Qoder Worker Runtime, and bundled third-party dependencies remain subject to their own licenses and terms. Runtime archives retain package license files and include `THIRD_PARTY_NOTICES.md`. This repository does not relicense or claim ownership of those components.

Do not publish runtime binaries unless your organization has confirmed the required redistribution rights. The publication script and workflow require `QODER_REDISTRIBUTION_AUTHORIZED=true` as an explicit release gate.

## Reproducible build

Requirements:

- Node.js 22 or newer
- npm
- Network access to the official npm registry and Qoder Worker download endpoint
- An externally supplied `QODER_RUNTIME_CDN_BASE` HTTPS base URL

Install fixed dependencies without running package lifecycle scripts:

```bash
npm ci --ignore-scripts
```

Build all five archives:

```bash
QODER_RUNTIME_CDN_BASE=<external-cdn-base-url> npm run build:qoder
```

Build output is written to `dist-qoder-runtime/`:

- five platform archives
- `qoder-runtime-manifest.json`
- `SHA256SUMS`

The builder verifies the official Worker checksum before extraction, rejects unsafe archive entries and links, records every bundled file in `runtime-files.json`, and produces deterministic archive metadata.

## Platform verification

Run verification on the platform matching the current machine:

```bash
npm run verify:qoder
```

Verification checks:

- archive size and SHA-256
- archive path and entry safety
- Runtime, SDK, Worker, platform, and architecture identity
- every file against `runtime-files.json`
- SDK dynamic loading and Worker path resolution
- Worker startup reaching the expected authentication or network boundary

CI runs this check independently on all five supported targets before publication.
The release workflow reads `QODER_RUNTIME_CDN_BASE` from a GitHub Repository Variable; no deployment URL is committed to this repository.

## Publishing a GitHub Release

Publication is intentionally gated and idempotent. Existing immutable assets are downloaded and compared instead of overwritten.

```bash
QODER_REDISTRIBUTION_AUTHORIZED=true \
AGENT_WORKER_RELEASE_TOKEN=... \
npm run publish:qoder
```

The token needs only Release content permissions for `hedgehog-finance/agent-worker`. The script creates a draft Release, uploads missing assets, reads every asset back, verifies its digest, and publishes the Release only after verification succeeds.

CDN promotion is deployment-specific and is not performed by this public repository.
