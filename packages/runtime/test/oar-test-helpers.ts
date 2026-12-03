import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  AvailableInstallation,
  ControlOutcome,
  InputImage,
  RefusedSessionOptions,
  RuntimeCredentials,
  Session,
  SessionCapabilityDeclaration,
  SessionOptions
} from '@botiverse/oar';
import { scriptedRuntime, type ScriptedTurn } from '@botiverse/oar/testing';

import {
  createDefaultOarRuntimeAdapter,
  type OarRuntimeAdapter,
  type OarRuntimeKind,
  type OarSessionOpenContext
} from '../src/index.js';

export const SCOPE_ID = '22222222-2222-4222-8222-222222222222';
export const CREDENTIAL_ID = '33333333-3333-4333-8333-333333333333';
export const SECRET = 'sk-workbench-oar-synthetic-secret';

/** Minimal valid 1x1 PNG header + chunks for input-image tests. */
export const PNG_1X1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
]);

export function temporaryDirectory(prefix = 'workbench-oar-'): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function workspace(root: string, name = 'workspace'): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

export async function waitFor<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 6_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export interface RecordedSessionOpen {
  readonly index: number;
  readonly kind: OarRuntimeKind;
  readonly installation: AvailableInstallation;
  readonly options: SessionOptions;
  readonly context?: OarSessionOpenContext;
  readonly sessionId: string;
  disposed: boolean;
}

export interface RecordedTurnInput {
  readonly sessionId: string;
  readonly delivery: 'prompt' | 'steer' | 'queue';
  readonly input: string;
  readonly inputId?: string;
  readonly images?: readonly InputImage[];
}

export interface ScriptedOarAdapterOptions {
  readonly versions?: Partial<Record<OarRuntimeKind, string>>;
  readonly sessionCapabilities?: (
    kind: OarRuntimeKind,
    installation: AvailableInstallation
  ) => SessionCapabilityDeclaration | Promise<SessionCapabilityDeclaration>;
  readonly refusedSessionOptions?: (
    kind: OarRuntimeKind,
    installation: AvailableInstallation
  ) => RefusedSessionOptions | Promise<RefusedSessionOptions>;
  readonly credentialsOf?: (
    kind: OarRuntimeKind
  ) => RuntimeCredentials | undefined | Promise<RuntimeCredentials | undefined>;
  readonly beforeOpenSession?: (
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options: SessionOptions,
    context?: OarSessionOpenContext
  ) => void | Promise<void>;
  readonly overrideSessionId?: (
    kind: OarRuntimeKind,
    installation: AvailableInstallation,
    options: SessionOptions,
    defaultId: string
  ) => string;
  readonly onPrompt?: (
    input: string,
    inputOptions: Parameters<Session['prompt']>[1],
    sessionId: string,
    basePrompt: () => Promise<ControlOutcome>
  ) => Promise<ControlOutcome>;
  readonly onAbort?: (
    sessionId: string,
    baseAbort: () => Promise<ControlOutcome>
  ) => Promise<ControlOutcome>;
  readonly wrapSession?: (session: Session, index: number, options: SessionOptions) => Session;
  readonly turn?: (
    turn: ScriptedTurn,
    context: {
      readonly kind: OarRuntimeKind;
      readonly sessionIndex: number;
      readonly openOptions: SessionOptions;
    }
  ) => void | Promise<void>;
  readonly reportedModel?: string | ((kind: OarRuntimeKind, options: SessionOptions) => string);
  readonly sessionImages?: boolean;
  readonly sessionSteer?: boolean;
  readonly rejectEffort?: boolean;
  readonly onDispose?: (
    sessionId: string,
    index: number,
    baseDispose: () => Promise<void>
  ) => Promise<void>;
  readonly overrides?: Partial<OarRuntimeAdapter>;
}

const DEFAULT_VERSIONS: Readonly<Record<OarRuntimeKind, string>> = {
  opencode: '2.4.3',
  codex: '0.170.0',
  claude: '2.1.322',
  pi: '1.5.2',
  antigravity: '1.6.0',
  kimi: '1.0.0',
  grok: '1.0.0',
  qwen: '1.0.0',
  bottega: '1.0.0',
  dsh: '1.0.0',
  factory: '1.0.0',
  qoder: '1.2.0',
  codebuddy: '1.0.0',
  devin: '1.0.0'
};

export interface ScriptedOarHarness {
  readonly adapter: OarRuntimeAdapter;
  readonly openedSessions: RecordedSessionOpen[];
  readonly inputs: RecordedTurnInput[];
  readonly activeSessions: Map<string, Session>;
}

export function createScriptedOarAdapter(
  options: ScriptedOarAdapterOptions = {}
): ScriptedOarHarness {
  const realAdapter = createDefaultOarRuntimeAdapter();
  const openedSessions: RecordedSessionOpen[] = [];
  const inputs: RecordedTurnInput[] = [];
  const activeSessions = new Map<string, Session>();

  const adapter: OarRuntimeAdapter = {
    probeInstallation: async (kind, executablePath) => ({
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version: options.versions?.[kind] ?? DEFAULT_VERSIONS[kind]
    }),
    sessionCapabilities: async (kind, installation) => {
      if (options.sessionCapabilities !== undefined) {
        return options.sessionCapabilities(kind, installation);
      }
      const refused =
        options.refusedSessionOptions !== undefined
          ? await options.refusedSessionOptions(kind, installation)
          : undefined;
      return {
        mcpTransports: kind === 'dsh' ? [] : ['stdio', 'http'],
        steer: options.sessionSteer ?? true,
        images: options.sessionImages ?? true,
        ...(refused === undefined ? {} : { refusedSessionOptions: refused })
      };
    },
    refusedSessionOptions: async (kind, installation) => {
      if (options.refusedSessionOptions !== undefined) {
        return options.refusedSessionOptions(kind, installation);
      }
      return {};
    },
    credentialsOf: async (kind) => {
      if (options.credentialsOf !== undefined) {
        return options.credentialsOf(kind);
      }
      return realAdapter.credentialsOf(kind);
    },
    authStatus: async () => ({ kind: 'logged_in', source: 'scripted' }),
    providers: async () => [],
    listModels: async () => ({ kind: 'ok', models: [] }),
    accountUsage: async () => undefined,
    openSession: async (kind, installation, sessionOptions, context) => {
      await options.beforeOpenSession?.(kind, installation, sessionOptions, context);
      const sessionIndex = openedSessions.length;
      const modelLabel =
        typeof options.reportedModel === 'function'
          ? options.reportedModel(kind, sessionOptions)
          : (options.reportedModel ?? sessionOptions.model ?? 'scripted-1');

      const rt = scriptedRuntime({
        id: kind,
        model: modelLabel,
        turn: async (turn) => {
          if (options.turn !== undefined) {
            await options.turn(turn, { kind, sessionIndex, openOptions: sessionOptions });
            return;
          }
          turn.say(`reply:${turn.input}`);
        }
      });
      const rtInstall = await rt.installation();
      if (rtInstall.kind !== 'available') {
        throw new Error('scriptedRuntime installation unexpectedly unavailable');
      }
      const forwardOptions: SessionOptions =
        options.rejectEffort === true
          ? sessionOptions
          : (() => {
              const copy = { ...sessionOptions };
              delete (copy as { effort?: string }).effort;
              delete (copy as { launchArgs?: readonly string[] }).launchArgs;
              return copy;
            })();
      const baseSession = await rt.session(rtInstall, forwardOptions);
      const effectiveSessionId =
        options.overrideSessionId !== undefined
          ? options.overrideSessionId(kind, installation, sessionOptions, baseSession.id)
          : baseSession.id;

      const record: RecordedSessionOpen = {
        index: sessionIndex,
        kind,
        installation,
        options: sessionOptions,
        ...(context === undefined ? {} : { context }),
        sessionId: effectiveSessionId,
        disposed: false
      };
      openedSessions.push(record);

      const wrappedCapabilities = {
        ...baseSession.capabilities,
        images: options.sessionImages ?? baseSession.capabilities.images
      };

      const wrapped: Session = {
        ...baseSession,
        id: effectiveSessionId,
        capabilities: wrappedCapabilities,
        prompt: async (input, inputOptions) => {
          inputs.push({
            sessionId: effectiveSessionId,
            delivery: 'prompt',
            input,
            ...(inputOptions?.inputId === undefined ? {} : { inputId: inputOptions.inputId }),
            ...(inputOptions?.images === undefined ? {} : { images: inputOptions.images })
          });
          const runBase = () => baseSession.prompt(input, inputOptions);
          if (options.onPrompt !== undefined) {
            return options.onPrompt(input, inputOptions, effectiveSessionId, runBase);
          }
          return runBase();
        },
        ...(options.sessionSteer === false
          ? { steer: undefined }
          : {
              steer: async (input: string, inputOptions?: Parameters<NonNullable<Session['steer']>>[1]) => {
                inputs.push({
                  sessionId: effectiveSessionId,
                  delivery: 'steer',
                  input,
                  ...(inputOptions?.inputId === undefined ? {} : { inputId: inputOptions.inputId }),
                  ...(inputOptions?.images === undefined ? {} : { images: inputOptions.images })
                });
                return baseSession.steer!(input, inputOptions);
              }
            }),
        queue: async (input, inputOptions) => {
          inputs.push({
            sessionId: effectiveSessionId,
            delivery: 'queue',
            input,
            ...(inputOptions?.inputId === undefined ? {} : { inputId: inputOptions.inputId }),
            ...(inputOptions?.images === undefined ? {} : { images: inputOptions.images })
          });
          return baseSession.queue(input, inputOptions);
        },
        withdraw: baseSession.withdraw ? (inputId) => baseSession.withdraw!(inputId) : undefined,
        abort: () =>
          options.onAbort !== undefined
            ? options.onAbort(effectiveSessionId, () => baseSession.abort())
            : baseSession.abort(),
        events: (observer, eventOptions) => baseSession.events(observer, eventOptions),
        rawEvents: (observer, cursor) => baseSession.rawEvents(observer, cursor),
        records: () => baseSession.records(),
        graph: () => baseSession.graph(),
        status: () => baseSession.status(),
        usage: () => baseSession.usage(),
        model: () => baseSession.model(),
        effort: () => baseSession.effort(),
        dispose: async () => {
          const baseDispose = async () => {
            await baseSession.dispose();
            record.disposed = true;
            activeSessions.delete(effectiveSessionId);
          };
          if (options.onDispose !== undefined) {
            await options.onDispose(effectiveSessionId, sessionIndex, baseDispose);
            record.disposed = true;
            activeSessions.delete(effectiveSessionId);
            return;
          }
          await baseDispose();
        }
      };

      const finalSession =
        options.wrapSession !== undefined
          ? options.wrapSession(wrapped, sessionIndex, sessionOptions)
          : wrapped;
      activeSessions.set(effectiveSessionId, finalSession);
      return finalSession;
    },
    ...options.overrides
  };

  return { adapter, openedSessions, inputs, activeSessions };
}
