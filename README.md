# Agent Worker

Build and verify self-contained Qoder runtimes for Hedgehog Gateway. Each archive contains one edition's SDK, its paired Worker, native platform files, and production dependencies. Node.js is supplied by the consuming application; it is not bundled.

This repository maintains packaging and release tooling. Gateway owns Agent discovery, authentication, model selection, sessions, cancellation, and adapter lifecycle management. Codex, Claude Code, and WorkBuddy / CodeBuddy use their own installations and are not packaged here.

## Release candidates

Global and CN SDK `1.0.63` both require Worker `1.2.0` and use wire protocol `1.5.0`. The build validates the version pair against each SDK's runtime manifest. The standalone login CLI has its own release schedule.

## Published runtimes

| Edition | SDK package | SDK | Worker | Wire protocol |
| --- | --- | --- | --- | --- |
| Global | `@qoder-ai/qoder-agent-sdk` | `1.0.58` | `1.1.81` | `1.5.0` |
| CN | `@qodercn-ai/qodercn-agent-sdk` | `1.0.58` | `1.1.81` | `1.5.0` |

Both editions are published as verified GitHub Releases: [Global](https://github.com/hedgehog-finance/agent-worker/releases/tag/qoder-runtime-v1.0.58-worker-1.1.81) and [CN](https://github.com/hedgehog-finance/agent-worker/releases/tag/qoder-cn-runtime-v1.0.58-worker-1.1.81). Each release includes five platform archives, an edition manifest, and `SHA256SUMS`. CDN synchronization and Gateway production promotion are separate operations. Older releases remain unchanged. The login CLI is a separate product with its own version and authorization flow.

Production dependency versions and integrity hashes are pinned in `package-lock.json`. Builds verify the SDK's official runtime manifest and the downloaded Worker's published checksum and edition identity. Do not replace a paired Worker with an unrelated CLI or a newer `latest` build.

## Supported targets

| Target | Native CI runner | Startup checks on Node 22.19.0 / 24 |
| --- | --- | --- |
| `darwin-arm64` | `macos-15` | Required for both editions |
| `darwin-x64` | `macos-15-intel` | Required for both editions |
| `linux-arm64` | `ubuntu-24.04-arm` | Required for both editions |
| `linux-x64` | `ubuntu-24.04` | Required for both editions |
| `win32-x64` | `windows-2025` | Required for both editions |

The workflow checks each target on Node `22.19.0` and `24`. Runner labels follow the [GitHub-hosted runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners); a separate check rejects a platform, architecture, or Node version that does not match the matrix entry. A successful cross-platform build does not establish native compatibility. Windows ARM64 is not a target, and WSL results do not count as Windows native results.

## Build locally

Requirements: Node.js 22.19.0 or newer, npm, and network access to the official npm registry and Qoder Worker endpoints. Supply an HTTPS deployment base through `QODER_RUNTIME_CDN_BASE`; credentials, query strings, and fragments are rejected. No deployment URL is committed here.

Install without running third-party lifecycle scripts, then run the offline regression tests:

```sh
npm ci --ignore-scripts
npm test
```

Set the deployment base in the current shell. Replace the example value with your deployment base before producing release metadata.

macOS / Linux:

```sh
export QODER_RUNTIME_CDN_BASE='https://downloads.example.com/runtimes'
```

Windows PowerShell:

```powershell
$env:QODER_RUNTIME_CDN_BASE = 'https://downloads.example.com/runtimes'
```

The following npm commands work in either shell. Build both editions for local comparison, or build a single edition into its own directory:

```sh
npm run build:qoder -- ./dist-qoder-runtime/candidate-all --edition=all
npm run verify:qoder -- ./dist-qoder-runtime/candidate-all
```

```sh
npm run build:qoder -- ./dist-qoder-runtime/candidate-global --edition=global
npm run build:qoder -- ./dist-qoder-runtime/candidate-cn --edition=cn
```

The output directory must be absent or empty. The builder refuses to delete earlier candidates. With no output argument, it uses `dist-qoder-runtime/`; with no edition argument, it builds Global only. Each verification invocation checks every manifest in its chosen directory on the current native platform.

Each edition produces five `.tar.gz` archives, an edition manifest, and `SHA256SUMS`. An `all` build produces ten archives, two manifests, and one combined checksum file. Publication accepts exactly one edition per directory; build that edition separately rather than copying a combined checksum file into a release directory.

The Global manifest is `qoder-runtime-manifest.json`; the CN manifest is `qoder-runtime-cn-manifest.json`. Archives contain:

```text
qoder-runtime/
  runtime-identity.json
  runtime-files.json
  THIRD_PARTY_NOTICES.md
  node_modules/
    <edition SDK>/dist/index.js
    <edition SDK>/dist/_worker/qoder-worker-runtime.obf.mjs
    <production dependencies and their license files>
```

Builds remove the other edition's SDK, npm command shims, and generated installation metadata. They preserve native payloads and third-party licenses, reject unsafe archive paths and links, and generate file inventories, sizes, and SHA-256 values from the actual output. Fixed timestamps and pinned inputs support reproducible output; verify hashes again before promoting any build.

## Verification and Gateway integration

`npm test` uses Node's built-in test runner. It covers structured startup acceptance and rejection, preservation of existing output, configuration validation, native CI identity checks, and publication authorization gates. It makes no network requests and does not publish anything.

`npm run verify:qoder -- <directory>` checks archive size and SHA-256, entry safety, edition and version identities, the file inventory, SDK loading, and Worker path resolution. It then starts the packaged Worker using the current Node executable, a temporary configuration directory, an explicit daemon, and a synthetic invalid token. It sends no user message or model task.

Startup must produce a version-matched initialization event or an explicit, typed, non-retryable `access_token_invalid` rejection. The supported terminal rejection must be an error result with zero turns. A bare transport closure, text resembling an authentication error, unexpected error type, network failure, or timeout fails verification. Daemon initialization and query startup each have a 30-second deadline. The verifier closes the query and stops its owned daemon before removing the temporary directory.

The SDK requires deliberate daemon ownership in the consuming adapter:

- Start a daemon explicitly and pass it to `query()`. Calling `query.close()` alone does not stop the SDK's default process-wide daemon.
- Track ownership before constructing a query, including isolated calls. Stop only daemons owned by that adapter; do not shut down another session's daemon.
- Serialize start and stop. Close active queries to unblock initialization, await pending daemon creation, and stop late arrivals before they can dispatch a prompt.
- Keep failed cleanup handles for retry. Reject configuration or account replacement while resources remain open.
- Apply one deadline across daemon creation and the isolated request. An expired or cancelled request must not create a new query or dispatch a prompt.

These lifecycle rules are implemented and tested in Gateway, not as a second adapter in this repository. The public verifier and startup helper match Gateway's corresponding tooling. The public builder intentionally reads its root package files and accepts external CDN / repository configuration; Gateway supplies its own package location and deployment defaults.

## CI and release process

The workflow is manual (`workflow_dispatch`) and defaults to `publish=false`. Each invocation builds one edition, uploads a candidate artifact, then runs regression tests and native verification for all five targets on both Node baselines. The published pair passed [Global CI](https://github.com/hedgehog-finance/agent-worker/actions/runs/41613256671) and [CN CI](https://github.com/hedgehog-finance/agent-worker/actions/runs/41613262726), with ten native jobs per edition. The automatic publication jobs were disabled; the verified CI artifacts were published using the gated script after local digest comparison.

Before a future publication:

1. Review the source, fixed versions, licenses, and generated artifacts. Configure the repository variable `QODER_RUNTIME_CDN_BASE` for the intended deployment.
2. Run with `publish=false` and inspect all ten native jobs for that edition. Repeat for the other edition as needed.
3. Confirm redistribution authorization and approve publication separately. A `publish=true` run builds and verifies again before entering the `production` environment; compare its resulting hashes with the reviewed candidate.
4. Publish one edition at a time. Read back every release asset and verify its digest before promoting that exact manifest to Gateway.

The publisher requires the GitHub CLI (`gh`), `AGENT_WORKER_RELEASE_TOKEN` with Release content permissions, and the edition's explicit authorization flag. `AGENT_WORKER_REPOSITORY` defaults to `hedgehog-finance/agent-worker`; use the same value for building and publishing when targeting another repository.

For an authorized future Global release, set `QODER_REDISTRIBUTION_AUTHORIZED=true`; for CN, set `QODERCN_REDISTRIBUTION_AUTHORIZED=true`. Set environment variables using your shell's syntax as shown above. Do not store tokens in this repository. Then run against the separately built edition directory:

```sh
npm run publish:qoder -- ./dist-qoder-runtime/candidate-global
```

The publisher creates a draft when needed, uploads missing assets, compares existing assets without replacing them, downloads every asset for byte verification, and publishes only after those checks pass. CDN upload and promotion are deployment-specific and are outside this repository.

Gateway production promotion remains separate from publishing this repository. At release time, the consuming Gateway descriptor still marks this pair unpublished. A separate promotion can enable downloads after its deployment requirements are met. Keep the descriptor aligned with the exact manifest sizes and hashes, verify each enabled source, and retain old releases and caches for existing consumers.

## Licensing

The repository MIT license applies only to Hedgehog-owned scripts, workflows, tests, and documentation. Qoder SDK, Qoder Worker Runtime, and third-party dependencies retain their own licenses and terms. Runtime archives preserve their license files and include `THIRD_PARTY_NOTICES.md`; this repository does not relicense those components.

Do not publish binaries unless your organization has confirmed the required redistribution rights. The script and workflow enforce the edition-specific authorization flags described above.

## Validation record — 2026-11-03

Ten Global / CN archives were built locally. The public and Gateway builders produced identical archives, manifests, and checksums with matching configuration. Both editions passed native startup and shutdown checks on macOS ARM64 with Node 22.19.0, 22.23.1, and 24.11.1. Synthetic-token rejection verifies startup and error handling; it is not authenticated inference acceptance.

The public repository's 25 offline tests passed independently on Node 22.19.0 and 24.11.1. All ten existing archives were rechecked against their inventories, manifests, and Gateway descriptor; their bytes and hashes remain unchanged. Workflow syntax, the five-target / two-Node matrix, and all authored JavaScript syntax checks passed locally.

Gateway's separate audit passed 830 external-Agent regression tests on Node 22.19.0 (four opt-in tests skipped), 55 Qoder tests on Node 24.11.1, and 130 session-pool / adapter-manager tests. A Global account smoke covered tools and final shutdown. These suites overlap and must not be added together as a unique test count; they are consumer-side evidence, not results from this repository's CI.

The release source is [db67172](https://github.com/hedgehog-finance/agent-worker/commit/db671729508a3e332a0fbefcf159252fac937a91); both release tags point to that tested commit. All 20 native CI jobs passed: five targets, two Node baselines, and two editions. Each job ran the 25 offline tests and the native artifact startup/shutdown verifier. The Node 24 line resolved to 24.22.1 in CI. Downloaded CI archives and manifests matched the local candidates exactly, and all seven assets per edition were read back and verified before publication.

These checks cover packaged SDK/Worker loading, structured startup rejection, and owned-daemon shutdown. They do not establish every native tool or full Gateway lifecycle behavior on each OS. Full cross-platform authenticated conversations, tool execution, cancellation under load, file-lock contention, and process-tree scenarios remain separate acceptance work. CN authenticated inference remains pending. This release did not synchronize the CDN or promote the Gateway production descriptor.

Repository documentation, authored code comments, and future release commit messages use English.
