# Managed memory connections

This is the W09 A1 host surface for one pinned MCP memory engine. It is an ordinary `workbench-mcp-v1` MCP connection underneath; the product does not introduce a second Runtime gateway, search index, or automatic chat-history injection.

## Engine pin

The only preset engine is `@modelcontextprotocol/server-memory@2.1.1`, installed as a production dependency of `@workbench/server`. The host resolves its exact `dist/index.js`, verifies the package version, bin, Node `>=24`, and entry SHA256 `2171a2d4…`, and launches the array `[realpath(process.execPath), entry]`. It does not use `npx`, a shell, a global install, or a cross-repository path, and it does not import the engine.

## HTTP surface

All routes use the existing loopback write guard, JSON content type, and public error envelope.

| Method and route | Body | Result |
| --- | --- | --- |
| `GET /api/memory-connections?includeArchived=true\|false` | none | `{data: MemoryConnectionSummary[]}` |
| `POST /api/memory-connections` | `{name, description?, ownership?}` | 201 `{data: MemoryConnectionSummary}` |
| `GET /api/memory-connections/:resourceId` | none | 200 summary, including archived status |
| `POST /api/memory-connections/:resourceId/archive` | `{expectedRevision}` | 200 archived summary |

The POST body never accepts a path, command, environment, or secret. Role binding continues through the existing role `resources` PATCH with the returned `resourceRef`; there is no separate binding API.

`ownership` is the existing `{kind:'shared'}` or `{kind:'role', roleId}`.

## Summary

```json
{
  "connectionId": "<resource UUID>",
  "resourceRef": { "resourceId": "<resource UUID>", "revision": 1 },
  "name": "Local memory",
  "description": "",
  "ownership": { "kind": "shared" },
  "archived": false,
  "engine": { "name": "server-memory", "version": "2.1.1", "transport": "stdio" },
  "location": {
    "scope": "product-data",
    "relativeDirectory": "memory-connections/<resource UUID>",
    "fileName": "memory.jsonl"
  },
  "status": "ready",
  "missing": []
}
```

`status` is one of:

- `ready`: the fixed engine is installed, the managed definition is present, the owned connection directory is writable/traversable, and `memory.jsonl` is a regular readable/writable file.
- `incomplete`: the definition or installed engine is unavailable.
- `data-unavailable`: the existing data path is missing or unsafe; no replacement path/file is created.
- `archived`: the resource is archived; data is retained.

`ready` does not mean that an engine process is connected or that graph contents were inspected. `missing` is a bounded list such as `definition`, `engine`, or `data`.

## Persistence

The data root is the product's configured `dataDir`, not the project workspace, runtime state, or `catalog-resources`:

```
<dataDir>/memory-connections/<resourceId>/memory.jsonl
```

New connection directories are `0700`; the empty file is created with `wx` and mode `0600`. The engine owns the JSONL graph and its `<file>.lock`/`.lock.break` coordination. The host does not run a second lock or write graph content.

The same `resourceRef` intentionally shares one file across roles/chats. A new resource UUID gets a new path. Archive and role unbinding never delete the file. The path is derived from the stable resource UUID and survives host restart; a missing/unsafe file is `data-unavailable`, not a reason to allocate a new path. This first stage does not provide import, restore, or permanent purge.

The product Runtime reader verifies the installed engine, exact managed definition, and data file after the existing exact execute authorization and before MCP secret reads or process start/reuse. Ordinary MCP resources are unaffected, and a headless host that replaces the reader does not automatically get this guard.

## Errors

Stable host reason codes:

| Code | Typical HTTP | Meaning |
| --- | --- | --- |
| `memory_host_unavailable` | 503 | managed capability/package store or engine host is unavailable |
| `memory_engine_unavailable` | 503 | pinned package/version/bin/Node/entry hash unavailable |
| `memory_path_unavailable` | 503 | owned data root/directory/file cannot be created or accessed |
| `memory_path_collision` | 409 | connection UUID path or file already exists; never reuse |
| `memory_connection_incomplete` | 503 | publication or exact managed definition is incomplete |
| `memory_connection_invalid` | 400 | malformed request/ownership |
| `memory_connection_not_found` | 404 | id is not a managed connection |
| `memory_connection_revision_conflict` | 409 | archive expectedRevision is stale |
| `memory_data_unavailable` | 503 | existing data file is missing, symlinked, or not usable |

Only an actual existing target (`EEXIST`) is `memory_path_collision` (409); permission, read-only filesystem, symlink, and other creation failures are `memory_path_unavailable` (503). No error or summary exposes MCP command/environment/headers, a secret, or an absolute data path.
