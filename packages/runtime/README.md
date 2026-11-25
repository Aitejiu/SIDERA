# @workbench/runtime

Local Runtime package for Agent Workbench. It is `private: true` and is verified
as a local tarball; it is not published by this repository.

Verified on macOS Darwin arm64 with Node `24.19.0`. The package has one public
root entry, `@workbench/runtime`, and one runtime dependency, `yaml@2.9.1`.

## Install from a local build

```sh
cd packages/runtime
npm run build
npm pack --offline --ignore-scripts --pack-destination /tmp/runtime-artifacts
mkdir -p /tmp/runtime-consumer
cd /tmp/runtime-consumer
npm install --offline --ignore-scripts --no-audit --no-fund \
  /tmp/runtime-artifacts/workbench-runtime-0.1.0.tgz
```

The tarball includes `dist/`, the Darwin `dist/macos-process-observer` helper
and `dist/mcp-stdio-launcher.js`. A Linux build does not contain the Darwin
helper. The package must not be used through a workspace symlink when checking
an independent install.

## Public entry

Use only the root import. Do not deep-import `dist/*` or reach into a sibling
workspace.

- `createRuntimeModule(options)` constructs the module.
- `runtimeMigrations` is the ordered migration list.
- `RuntimeModule` exposes registry/installations, discovery, executions,
  nativeSessions, nativeStatus, models, migrations and `close()`.
- `RuntimeDatabase` is the host-owned connection contract:
  `prepare`, `exec`, `transaction(fn)` and the caller owns `close()`.
- `LocalOwnerRuntimeAuthorizer` and the public Runtime contracts are available
  from the same root.

Import and `createRuntimeModule()` without a database are inert: they do not
open SQLite, read credentials, probe installations or spawn processes. A host
that wants native work explicitly supplies a database, `dataRoot`, an
authorizer and (for credential-backed preparation) a secret reader, then
applies `runtimeMigrations` itself before using the module. Runtime never
imports Chat, Catalog, Server or Web and never owns the host database.

## Supported kinds

The package contains the existing OpenCode, Codex, Claude Code and Pi adapter
implementations. Each registered installation has its own `runtimeId`; selecting
one is explicit. Discovery returns candidates only and does not execute them or
authenticate. A candidate or a version probe is not a model/account/Session
claim.

## Package-external verification

From the repository root:

```sh
npm run verify:packed -w @workbench/runtime -- --out /tmp/s1-verification
```

The script builds and packs the current source, installs the tarball in a fresh
consumer outside the repository (offline, no workspace symlinks), checks the
ESM root import and strict NodeNext TypeScript, and runs a host that uses the
installed package. The host applies the Runtime migrations to a temporary
SQLite connection it owns and exercises:

- a synthetic OpenCode HTTP/SSE executable through the real public execution
  gateway (`start` → events/state → duplicate operation → `close`);
- a synthetic Codex JSON-RPC app-server child through the same gateway;
- the packaged MCP stdio launcher with a temporary descriptor/target and owned
  process exit;
- four-kind discovery with three distinct Codex paths, a symlink alias,
  no version probes and no execution;
- denied authorization and an unsupported Codex resource path with zero native
  prompt/spawn/secret reads.

The fixture files live under `test/packed-runtime/` and are test tools, not
production imports. They are synthetic; no user CLI, account, provider,
credential, real project or Native Session is used. Evidence is written to the
requested `--out` directory by the executor.

## Limits

The package has only been verified on macOS arm64 in this round. Linux, a
second Mac architecture, remote hosts, published-package signing and real
accounts/providers remain unverified. The `private: true` package is not a
public release.
