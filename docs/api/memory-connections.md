# Managed memory connections

This is the W09 A1 host surface for one pinned MCP memory engine. It is an ordinary `sidera-mcp-v1` MCP connection underneath; the product does not introduce a second Runtime gateway, search index, or automatic chat-history injection.

## Engine pin

The only preset engine is `@modelcontextprotocol/server-memory@2.1.1`, installed as a production dependency of `@sidera/server`. The host resolves its exact `dist/index.js`, verifies the package version, bin, Node `>=24`, and entry SHA256 `2171a2d4…`, and launches the array `[realpath(process.execPath), entry]` for normal MCP sessions. It does not use `npx`, a shell, a global install, or a cross-repository path. Connection creation/verification and service startup do not spawn the engine process; the loopback item read/write routes import the already verified fixed engine's `KnowledgeGraphManager` on demand to reuse its graph schema and lock protocol.

## HTTP surface

All routes use the existing loopback write guard, JSON content type, and public error envelope.

| Method and route | Body | Result |
| --- | --- | --- |
| `GET /api/memory-connections?includeArchived=true\|false` | none | `{data: MemoryConnectionSummary[]}` |
| `POST /api/memory-connections` | `{name, description?, ownership?}` | 201 `{data: MemoryConnectionSummary}` |
| `GET /api/memory-connections/:resourceId` | none | 200 summary, including archived status |
| `GET /api/memory-connections/:resourceId/items` | none | 200 `{connectionId, archived, entities, relations}`; ready and archived are readable |
| `POST /api/memory-connections/:resourceId/items` | `{entityName, entityType?, observation}` | 200 latest graph; archived returns 409 `memory_connection_archived` |
| `POST /api/memory-connections/:resourceId/items/delete` | `{entityName, observation?}` | 200 latest graph; omitted observation deletes the entity group and its relations |
| `POST /api/memory-connections/:resourceId/archive` | `{expectedRevision}` | 200 archived summary |

The POST body never accepts a path, command, environment, or secret. Role binding continues through the existing role `resources` PATCH with the returned `resourceRef`; there is no separate binding API.

`ownership` is the existing `{kind:'shared'}` or `{kind:'role', roleId}`.

### Graph items

`GET /items` returns the current entities and relations from the same `memory.jsonl` file:

```json
{
  "connectionId": "<resource UUID>",
  "archived": false,
  "entities": [
    {
      "name": "代码与工具偏好",
      "entityType": "偏好与记忆",
      "observations": ["始终使用中文回复，测试统一使用 vitest"]
    }
  ],
  "relations": []
}
```

`POST /items` requires `entityName` (1-200 characters), optional `entityType` (1-100), and `observation` (1-4000). If the entity already exists, the observation is appended; otherwise a new entity is created with the supplied or default `偏好与记忆` type. `POST /items/delete` deletes one observation when supplied, then removes an empty entity only when no relation references it; omitting `observation` deletes the whole entity and its relations. Mutations are rejected with `409 memory_connection_archived` on archived connections; reads remain available. All item routes are loopback-only and `cache-control: no-store`.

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

New connection directories are `0700`; the empty file is created with `wx` and mode `0600`. The engine owns the JSONL graph and its `<file>.lock`/`.lock.break` coordination. The host does not implement a second lock or alternate graph format. The item routes use the engine's official `KnowledgeGraphManager` against that same file, so reads and mutations share the official schema, permissions and cross-process lock protocol.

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
| `memory_connection_archived` | 409 | item mutation attempted on an archived connection |
| `memory_data_unavailable` | 503 | existing data file is missing, symlinked, or not usable |

Only an actual existing target (`EEXIST`) is `memory_path_collision` (409); permission, read-only filesystem, symlink, and other creation failures are `memory_path_unavailable` (503). No error or summary exposes MCP command/environment/headers, a secret, or an absolute data path.
