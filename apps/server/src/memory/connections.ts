import {
  mkdirSync,
  openSync,
  closeSync,
  existsSync,
  lstatSync,
  realpathSync,
  accessSync,
  constants as fsConstants
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  MANAGED_MEMORY_PRESET,
  isManagedMemoryPreset,
  type CatalogModule,
  type ManagedMemoryDraft,
  type ResourceRef,
  type ResourceSummary,
  type ResourceOwnership
} from '@sidera/catalog';
import { validateMcpDefinition, type McpDefinition, type McpDefinitionRead } from '@sidera/runtime';

import { MemoryConnectionError } from './errors.js';
import { resolveMemoryEngine, type MemoryEngine } from './engine.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface MemoryGraphEntity {
  readonly name: string;
  readonly entityType: string;
  readonly observations: readonly string[];
}

export interface MemoryGraphRelation {
  readonly from: string;
  readonly to: string;
  readonly relationType: string;
}

export interface MemoryItemsView {
  readonly connectionId: string;
  readonly archived: boolean;
  readonly entities: readonly MemoryGraphEntity[];
  readonly relations: readonly MemoryGraphRelation[];
}

export interface AddMemoryItemInput {
  readonly entityName: string;
  readonly entityType?: string;
  readonly observation: string;
}

export interface DeleteMemoryItemInput {
  readonly entityName: string;
  readonly observation?: string;
}

interface KnowledgeGraphLike {
  loadGraph(): Promise<{
    readonly entities: readonly MemoryGraphEntity[];
    readonly relations: readonly MemoryGraphRelation[];
  }>;
  createEntities(
    entities: readonly {
      readonly name: string;
      readonly entityType: string;
      readonly observations: readonly string[];
    }[]
  ): Promise<readonly unknown[]>;
  addObservations(
    observations: readonly {
      readonly entityName: string;
      readonly contents: readonly string[];
    }[]
  ): Promise<unknown>;
  deleteEntities(entityNames: readonly string[]): Promise<unknown>;
  deleteObservations(
    deletions: readonly {
      readonly entityName: string;
      readonly observations: readonly string[];
    }[]
  ): Promise<unknown>;
}

type KnowledgeGraphConstructor = new (memoryFilePath: string) => KnowledgeGraphLike;


export interface MemoryConnectionSummary {
  readonly connectionId: string;
  readonly resourceRef: ResourceRef;
  readonly name: string;
  readonly description: string;
  readonly ownership: ResourceOwnership;
  readonly archived: boolean;
  readonly engine: {
    readonly name: 'server-memory';
    readonly version: '2.1.1';
    readonly transport: 'stdio';
  };
  readonly location: {
    readonly scope: 'product-data';
    readonly relativeDirectory: string;
    readonly fileName: 'memory.jsonl';
  };
  readonly status: 'ready' | 'incomplete' | 'data-unavailable' | 'archived';
  readonly missing: readonly string[];
}

export interface MemoryConnectionServiceOptions {
  readonly catalog: CatalogModule;
  readonly root: string;
  readonly resolveEngine?: () => MemoryEngine;
  /** Test seam for the same read-only access checks; production defaults to fs. */
  readonly access?: (path: string, mode: number) => void;
  /** Test seam for the same mkdir errno classification; production defaults to fs. */
  readonly mkdir?: (path: string, mode: number) => void;
}

export interface RuntimeDefinition {
  readonly definition: McpDefinitionRead | McpDefinition;
}

function relativeDirectory(resourceId: string): string {
  return `memory-connections/${resourceId}`;
}
function fileFor(root: string, resourceId: string): string {
  return path.join(root, resourceId, 'memory.jsonl');
}
function engineInfo(engine: MemoryEngine): MemoryConnectionSummary['engine'] {
  return { name: 'server-memory', version: '2.1.1', transport: 'stdio' };
}
function expectedDefinition(engine: MemoryEngine, filePath: string): McpDefinition {
  return {
    format: 'sidera-mcp-v1',
    transport: 'stdio',
    enabled: true,
    command: [engine.nodePath, engine.entryPath],
    environment: {
      MEMORY_FILE_PATH: { kind: 'literal', value: filePath }
    }
  };
}
function isManaged(summary: ResourceSummary): boolean {
  return summary.kind === 'mcp' && isManagedMemoryPreset(summary.configuration);
}
export function isManagedMemorySummary(summary: ResourceSummary): boolean {
  return isManaged(summary);
}

export class MemoryConnectionService {
  readonly #catalog: CatalogModule;
  readonly #root: string;
  readonly #resolveEngine: () => MemoryEngine;
  readonly #access: (path: string, mode: number) => void;
  readonly #mkdir: (path: string, mode: number) => void;

  constructor(options: MemoryConnectionServiceOptions) {
    if (typeof options.root !== 'string' || !path.isAbsolute(options.root)) {
      throw new MemoryConnectionError('memory_path_unavailable', 'The product memory data directory is not configured.');
    }
    this.#catalog = options.catalog;
    this.#root = path.resolve(options.root);
    this.#resolveEngine = options.resolveEngine ?? resolveMemoryEngine;
    this.#access = options.access ?? accessSync;
    this.#mkdir = options.mkdir ?? ((target, mode) => mkdirSync(target, { mode }));
  }

  #engine(): MemoryEngine {
    try { return this.#resolveEngine(); }
    catch (error) {
      if (error instanceof MemoryConnectionError) throw error;
      throw new MemoryConnectionError('memory_engine_unavailable', 'The pinned memory engine is unavailable.');
    }
  }

  async #knowledgeGraphManager(filePath: string): Promise<KnowledgeGraphLike> {
    const engine = this.#engine();
    let module: { readonly KnowledgeGraphManager: KnowledgeGraphConstructor };
    if (existsSync(engine.entryPath)) {
      try {
        module = (await import(pathToFileURL(engine.entryPath).href)) as {
          readonly KnowledgeGraphManager: KnowledgeGraphConstructor;
        };
      } catch {
        throw new MemoryConnectionError(
          'memory_engine_unavailable',
          'The pinned memory engine could not be loaded.'
        );
      }
    } else {
      // The test seam may inject a synthetic entry path; fall back to the
      // installed package only when that path is absent.
      // @ts-expect-error -- @modelcontextprotocol/server-memory has no .d.ts export.
      module = (await import('@modelcontextprotocol/server-memory/dist/index.js')) as {
        readonly KnowledgeGraphManager: KnowledgeGraphConstructor;
      };
    }
    return new module.KnowledgeGraphManager(filePath);
  }

  #ensureRoot(): void {
    try {
      const info = lstatSync(this.#root);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new MemoryConnectionError('memory_path_unavailable', 'The memory data root is not an owned directory.');
      }
    } catch (error) {
      if (error instanceof MemoryConnectionError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new MemoryConnectionError('memory_path_unavailable', 'The memory data root is unavailable.');
      }
      try { mkdirSync(this.#root, { recursive: true, mode: 0o700 }); }
      catch { throw new MemoryConnectionError('memory_path_unavailable', 'The memory data root cannot be created.'); }
      const created = lstatSync(this.#root);
      if (!created.isDirectory() || created.isSymbolicLink()) {
        throw new MemoryConnectionError('memory_path_unavailable', 'The memory data root is not an owned directory.');
      }
    }
  }

  #prepareDefinition(resourceId: string, engine: MemoryEngine): McpDefinition {
    if (!UUID.test(resourceId)) throw new MemoryConnectionError('memory_connection_invalid', 'The generated connection id is invalid.');
    this.#ensureRoot();
    const directory = path.join(this.#root, resourceId);
    try {
      const existing = lstatSync(directory);
      if (existing !== undefined) {
        throw new MemoryConnectionError('memory_path_collision', 'The memory connection path already exists.');
      }
    } catch (error) {
      if (error instanceof MemoryConnectionError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new MemoryConnectionError('memory_path_unavailable', 'The memory connection path cannot be inspected.');
      }
    }
    try { this.#mkdir(directory, 0o700); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new MemoryConnectionError('memory_path_collision', 'The memory connection path already exists.');
      }
      throw new MemoryConnectionError('memory_path_unavailable', 'The memory connection path cannot be created.');
    }
    const file = path.join(directory, 'memory.jsonl');
    try {
      const fd = openSync(file, 'wx', 0o600);
      closeSync(fd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new MemoryConnectionError('memory_path_collision', 'The memory data file already exists.');
      }
      throw new MemoryConnectionError('memory_path_unavailable', 'The memory data file cannot be created.');
    }
    return expectedDefinition(engine, file);
  }

  #dataStatus(resourceId: string): 'ok' | 'missing' | 'unsafe' {
    try {
      const rootReal = realpathSync(this.#root);
      const rootInfo = lstatSync(this.#root);
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return 'unsafe';
      const directory = path.join(this.#root, resourceId);
      const directoryInfo = lstatSync(directory);
      if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) return 'unsafe';
      const file = path.join(directory, 'memory.jsonl');
      const fileInfo = lstatSync(file);
      if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) return 'unsafe';
      const fileReal = realpathSync(file);
      if (!fileReal.startsWith(`${rootReal}${path.sep}`)) return 'unsafe';
      this.#access(directory, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
      this.#access(file, fsConstants.R_OK | fsConstants.W_OK);
      return 'ok';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      return 'unsafe';
    }
  }

  #summary(summary: ResourceSummary, includeArchived: boolean): MemoryConnectionSummary {
    if (!isManaged(summary)) throw new MemoryConnectionError('memory_connection_not_found', 'The managed memory connection was not found.');
    const location = {
      scope: 'product-data' as const,
      relativeDirectory: relativeDirectory(summary.resourceId),
      fileName: 'memory.jsonl' as const
    };
    if (summary.archived) {
      if (!includeArchived) throw new MemoryConnectionError('memory_connection_not_found', 'The managed memory connection was not found.');
      return {
        connectionId: summary.resourceId,
        resourceRef: { resourceId: summary.resourceId, revision: summary.revision },
        name: summary.name,
        description: summary.description,
        ownership: summary.ownership ?? { kind: 'shared' },
        archived: true,
        engine: { name: 'server-memory', version: '2.1.1', transport: 'stdio' },
        location,
        status: 'archived',
        missing: []
      };
    }
    const missing: string[] = [];
    const definition = summary.package?.format === 'sidera-mcp-v1' && !summary.missing.includes('body');
    if (!definition) missing.push('definition');
    let engine: MemoryEngine | undefined;
    try { engine = this.#engine(); }
    catch { missing.push('engine'); }
    if (definition && engine !== undefined) {
      const expected = expectedDefinition(engine, fileFor(this.#root, summary.resourceId));
      const expectedDigest = validateMcpDefinition(expected).digest;
      if (summary.package?.digest !== expectedDigest) missing.push('definition');
    }
    const data = this.#dataStatus(summary.resourceId);
    if (data !== 'ok') missing.push('data');
    const status = missing.includes('data') ? 'data-unavailable' : missing.length > 0 ? 'incomplete' : 'ready';
    return {
      connectionId: summary.resourceId,
      resourceRef: { resourceId: summary.resourceId, revision: summary.revision },
      name: summary.name,
      description: summary.description,
      ownership: summary.ownership ?? { kind: 'shared' },
      archived: false,
      engine: engine === undefined ? { name: 'server-memory', version: '2.1.1', transport: 'stdio' } : engineInfo(engine),
      location,
      status,
      missing
    };
  }

  async create(draft: ManagedMemoryDraft): Promise<MemoryConnectionSummary> {
    const engine = this.#engine();
    const managed = this.#catalog.managedMemory;
    if (managed === undefined) {
      throw new MemoryConnectionError('memory_host_unavailable', 'Managed memory publication is unavailable on this host.');
    }
    let summary: ResourceSummary;
    try {
      summary = await managed.create(draft, (resourceId) => this.#prepareDefinition(resourceId, engine));
    } catch (error) {
      if (error instanceof MemoryConnectionError) throw error;
      if (error instanceof Error && 'code' in error && error.code === 'resource_store_unavailable') {
        throw new MemoryConnectionError('memory_host_unavailable', 'Managed memory publication is unavailable on this host.');
      }
      throw error;
    }
    return this.#summary(summary, true);
  }

  async list(options: { readonly includeArchived?: boolean } = {}): Promise<readonly MemoryConnectionSummary[]> {
    const resources = await this.#catalog.service.listResources({
      includeArchived: options.includeArchived
    });
    return resources.filter(isManaged).map((summary) => this.#summary(summary, options.includeArchived === true));
  }

  async get(resourceId: string): Promise<MemoryConnectionSummary> {
    let summary: ResourceSummary;
    try { summary = await this.#catalog.service.getResource({ resourceId }); }
    catch { throw new MemoryConnectionError('memory_connection_not_found', 'The managed memory connection was not found.'); }
    return this.#summary(summary, true);
  }

  async archive(resourceId: string, expectedRevision: number): Promise<MemoryConnectionSummary> {
    let summary: ResourceSummary;
    try { summary = await this.#catalog.service.getResource({ resourceId }); }
    catch { throw new MemoryConnectionError('memory_connection_not_found', 'The managed memory connection was not found.'); }
    if (!isManaged(summary)) throw new MemoryConnectionError('memory_connection_not_found', 'The managed memory connection was not found.');
    let archived: ResourceSummary;
    try { archived = await this.#catalog.service.archiveResource(resourceId, expectedRevision); }
    catch (error) {
      if (error instanceof Error && 'reasonCode' in error && error.reasonCode === 'revision_conflict') {
        throw new MemoryConnectionError('memory_connection_revision_conflict', 'The memory connection revision is stale.');
      }
      if (error instanceof Error && 'code' in error && error.code === 'revision_conflict') {
        throw new MemoryConnectionError('memory_connection_revision_conflict', 'The memory connection revision is stale.');
      }
      throw error;
    }
    return this.#summary(archived, true);
  }

  async #managedSummary(resourceId: string): Promise<ResourceSummary> {
    let summary: ResourceSummary;
    try {
      summary = await this.#catalog.service.getResource({ resourceId });
    } catch {
      throw new MemoryConnectionError(
        'memory_connection_not_found',
        'The managed memory connection was not found.'
      );
    }
    if (!isManaged(summary)) {
      throw new MemoryConnectionError(
        'memory_connection_not_found',
        'The managed memory connection was not found.'
      );
    }
    return summary;
  }

  async #graph(resourceId: string): Promise<MemoryItemsView> {
    const summary = await this.#managedSummary(resourceId);
    if (this.#dataStatus(resourceId) !== 'ok') {
      throw new MemoryConnectionError(
        'memory_data_unavailable',
        'The managed memory data file is missing or unsafe.'
      );
    }
    const manager = await this.#knowledgeGraphManager(fileFor(this.#root, resourceId));
    const graph = await manager.loadGraph();
    return {
      connectionId: resourceId,
      archived: summary.archived === true,
      entities: graph.entities.map((entity) => ({
        name: entity.name,
        entityType: entity.entityType,
        observations: [...entity.observations]
      })),
      relations: graph.relations.map((relation) => ({
        from: relation.from,
        to: relation.to,
        relationType: relation.relationType
      }))
    };
  }

  async items(resourceId: string): Promise<MemoryItemsView> {
    return this.#graph(resourceId);
  }

  async addItem(resourceId: string, input: AddMemoryItemInput): Promise<MemoryItemsView> {
    const summary = await this.#managedSummary(resourceId);
    if (summary.archived) {
      throw new MemoryConnectionError(
        'memory_connection_archived',
        'Archived memory connections are read-only.'
      );
    }
    if (this.#dataStatus(resourceId) !== 'ok') {
      throw new MemoryConnectionError(
        'memory_data_unavailable',
        'The managed memory data file is missing or unsafe.'
      );
    }
    const manager = await this.#knowledgeGraphManager(fileFor(this.#root, resourceId));
    const entityType = input.entityType?.trim() || '偏好与记忆';
    const created = await manager.createEntities([
      {
        name: input.entityName,
        entityType,
        observations: [input.observation]
      }
    ]);
    if (created.length === 0) {
      await manager.addObservations([
        { entityName: input.entityName, contents: [input.observation] }
      ]);
    }
    return this.#graph(resourceId);
  }

  async deleteItem(
    resourceId: string,
    input: DeleteMemoryItemInput
  ): Promise<MemoryItemsView> {
    const summary = await this.#managedSummary(resourceId);
    if (summary.archived) {
      throw new MemoryConnectionError(
        'memory_connection_archived',
        'Archived memory connections are read-only.'
      );
    }
    if (this.#dataStatus(resourceId) !== 'ok') {
      throw new MemoryConnectionError(
        'memory_data_unavailable',
        'The managed memory data file is missing or unsafe.'
      );
    }
    const manager = await this.#knowledgeGraphManager(fileFor(this.#root, resourceId));
    if (input.observation === undefined) {
      await manager.deleteEntities([input.entityName]);
    } else {
      await manager.deleteObservations([
        { entityName: input.entityName, observations: [input.observation] }
      ]);
      const graph = await manager.loadGraph();
      const entity = graph.entities.find((item) => item.name === input.entityName);
      const referenced = graph.relations.some(
        (relation) => relation.from === input.entityName || relation.to === input.entityName
      );
      if (entity !== undefined && entity.observations.length === 0 && !referenced) {
        await manager.deleteEntities([input.entityName]);
      }
    }
    return this.#graph(resourceId);
  }

  /**
   * Called by the product RuntimeResourceReader after exact execute
   * authorization, before Runtime reads MCP secrets/spawns. Read-only: it
   * never creates a directory or an empty file.
   */
  async assertRuntimeDefinition(input: {
    readonly summary: ResourceSummary | MemoryConnectionSummary;
    readonly definition: RuntimeDefinition['definition'];
  }): Promise<void> {
    const resourceId = 'resourceId' in input.summary
      ? input.summary.resourceId
      : input.summary.connectionId;
    let summary: ResourceSummary;
    if ('configuration' in input.summary) summary = input.summary;
    else summary = await this.#catalog.service.getResource({ resourceId });
    if (!isManaged(summary)) return;
    const engine = this.#engine();
    const expected = expectedDefinition(engine, fileFor(this.#root, resourceId));
    const expectedDigest = validateMcpDefinition(expected).digest;
    const actual = 'definition' in input.definition ? input.definition.definition : input.definition;
    let actualDigest: string;
    try { actualDigest = validateMcpDefinition(actual).digest; }
    catch { throw new MemoryConnectionError('memory_connection_incomplete', 'The managed memory definition is invalid.'); }
    if (actualDigest !== expectedDigest) {
      throw new MemoryConnectionError('memory_connection_incomplete', 'The managed memory definition does not match the installed engine and data path.');
    }
    if (this.#dataStatus(resourceId) !== 'ok') {
      throw new MemoryConnectionError('memory_data_unavailable', 'The managed memory data file is missing or unsafe.');
    }
  }
}

export { MANAGED_MEMORY_PRESET };
