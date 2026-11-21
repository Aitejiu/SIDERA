import type {
  RuntimeAuthorizer,
  RuntimeNativeStatus,
  RuntimeNativeStatusService,
  RuntimeNativeLoginPlan
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import type { RuntimeStore } from './store.js';
import type { CodexNativeStatusService } from './native-status-codex.js';
import type { ClaudeNativeStatusService } from './native-status-claude.js';
import type { PiNativeStatusService } from './native-status-pi.js';
import type { OpenCodeNativeStatusService } from './native-status.js';

/** Selects the selected installation's own bounded metadata reader. */
export class RuntimeNativeStatusRouter implements RuntimeNativeStatusService {
  readonly #store: RuntimeStore;
  readonly #opencode: OpenCodeNativeStatusService;
  readonly #codex: CodexNativeStatusService;
  readonly #claude: ClaudeNativeStatusService;
  readonly #pi: PiNativeStatusService;

  constructor(options: {
    readonly store: RuntimeStore;
    readonly opencode: OpenCodeNativeStatusService;
    readonly codex: CodexNativeStatusService;
    readonly claude: ClaudeNativeStatusService;
    readonly pi: PiNativeStatusService;
  }) {
    this.#store = options.store;
    this.#opencode = options.opencode;
    this.#codex = options.codex;
    this.#claude = options.claude;
    this.#pi = options.pi;
  }

  async planLogin(request: { readonly runtimeId: string; readonly providerId?: string }): Promise<RuntimeNativeLoginPlan> {
    const installation = this.#store.getInstallation(request.runtimeId);
    if (!installation) {
      return this.#opencode.planLogin!(request);
    }
    if (installation.kind === 'codex') return this.#codex.planLogin!(request);
    if (installation.kind === 'claude') return this.#claude.planLogin!(request);
    if (installation.kind === 'pi') return this.#pi.planLogin!(request);
    if (installation.kind === 'opencode') return this.#opencode.planLogin!(request);
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Runtime kind '${installation.kind}' does not expose native login guidance in this build.`,
      'unsupported_runtime_kind'
    );
  }

  async inspect(request: { readonly runtimeId: string; readonly providerId?: string }): Promise<RuntimeNativeStatus> {
    const installation = this.#store.getInstallation(request.runtimeId);
    if (!installation) {
      // The concrete reader owns the typed not-registered error.
      return this.#opencode.inspect(request);
    }
    if (installation.kind === 'codex') return this.#codex.inspect(request);
    if (installation.kind === 'claude') return this.#claude.inspect(request);
    if (installation.kind === 'pi') return this.#pi.inspect(request);
    if (installation.kind === 'opencode') return this.#opencode.inspect(request);
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Runtime kind '${installation.kind}' does not expose native account metadata in this build.`,
      'unsupported_runtime_kind'
    );
  }
}
