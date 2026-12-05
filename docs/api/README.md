# Public module interfaces

The workbench exposes serializable `workbench.v1` contracts. The browser is one consumer; another host can compose the catalog and runtime without creating a chat.

- [Catalog and credential references](catalog.md)
- [Managed memory connections](memory-connections.md)
- [Runtime execution, owned Sessions, and interactive terminals](runtime.md)
  - [Owned interactive terminals (`RuntimeModule.interactiveTerminals`)](runtime.md#owned-interactive-terminals-w14-t1)
- [Chat queue, compaction, workspace browse, preview & local open](chat.md)
- [Module ownership and dependency rules](../../ARCHITECTURE.md)

This index describes implemented interfaces. An available configuration record, a stored resource package, or an accepted execution receipt does not establish that a model call or native resource delivery has succeeded.
