# Harness Core

[Desktop v2 stack and local IPC contracts](v2/STACK.md) · [Windows build and verification](v2/BUILD.md)

Shared source for the Harness desktop and terminal tools. MIT.

* Desktop apps install this repository at a pinned Git revision as a build dependency. Run `node node_modules/@hongmengchen/harness-core/build.cjs` from the app to compile strict TypeScript into standalone CommonJS files. No install hooks, network fetches or global TypeScript are needed during compilation. The host provides Cordis and semver.
* Go tools import `github.com/hongmengchen/harness-core/terminal` for manifest v1, host hints and credential status. The npmrelease package verifies the registry, archive digest and platform executable. No account or credential storage is shared.
* Keep user-facing code, authentication providers and storage in their own applications. Never retry an operation after sending it to a worker. Only the handshake may be retried.

## Development

Node 24, pnpm 11.27.0 and Go 1.24.3 or later. Run `pnpm install --frozen-lockfile --ignore-scripts`, `pnpm test`, and `go test ./...`.
Release immutable revisions. Update consumer lockfiles together with tests of their standalone, plugin and terminal entry points.

The desktop build emits the shared stylesheet and the Windows project launcher only when their output paths are declared in the consuming .gitignore. Native Go tools can embed the same theme through the theme package. The read-only reusable workflow in .github/workflows/terminal.yml verifies the caller’s platform builds, install scripts and executable versions. Pin it to the same full commit as the module.
