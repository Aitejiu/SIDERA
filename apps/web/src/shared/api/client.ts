import type {
  InteractiveTerminalAcquireControlRequest,
  InteractiveTerminalCreateRequest,
  InteractiveTerminalInputRequest,
  InteractiveTerminalInterruptRequest,
  InteractiveTerminalKeysRequest,
  InteractiveTerminalRecreateRequest,
  InteractiveTerminalReleaseControlRequest,
  InteractiveTerminalResizeRequest,
  InteractiveTerminalScreenSnapshot,
  InteractiveTerminalSnapshot,
  InteractiveTerminalWriteReceipt
} from '../../features/terminals/types.js';
import {
  extractStrictDataEnvelope,
  parseInteractiveTerminalList,
  parseInteractiveTerminalScreen,
  parseInteractiveTerminalSnapshot,
  parseInteractiveTerminalWriteReceipt
} from '../../features/terminals/decoders.js';
import type {
  AgentBuilderTurnSnapshot,
  AgentBuilderTurnStartReceipt,
  AgentBuilderTurnStartRequest,
  ChatApprovalReplyReceipt,
  ChatAttachment,
  ChatCompactReceipt,
  ChatContextRestartReceipt,
  ChatContextRestartRequest,
  ChatDirectorySuggestions,
  ChatInput,
  ChatInterruptAndSendReceipt,
  ChatLocalCommandReceipt,
  ChatProjectContext,
  ChatProjectRef,
  ChatRecord,
  ChatRecordsPage,
  ChatRoleSwitchReceipt,
  ChatSummary,
  ChatTurnSnapshot,
  ChatWorkspaceSummary,
  ChatWorkspaceTextPreview,
  ChatWorkspaceTreeResult,
  CredentialSummary,
  CredentialUsage,
  DiscoveredHostSkill,
  ExecutionPermissionMode,
  ExecutionSnapshot,
  ImportHostSkillsResult,
  LocalAppsResult,
  McpDefinition,
  McpDefinitionRead,
  McpProbeResult,
  MemoryConnectionDraft,
  MemoryConnectionSummary,
  ModelInspectionRequest,
  ModelSelection,
  OpenLocalWorkspaceTargetReceipt,
  OpenLocalWorkspaceTargetRequest,
  ResolvedExecutionAssignment,
  PreparationResources,
  ResourceDraftInput,
  ResourceSummary,
  RoleDraft,
  RoleSummary,
  RuntimeConfigDraft,
  RuntimeConfigSummary,
  RuntimeDiscoveryResult,
  RuntimeInstallation,
  RuntimeListWithPreferences,
  RuntimeModelInspection,
  RuntimeLoginActionResult,
  RuntimeNativeStatus,
  RuntimePreferenceUpdateResult,
  RuntimeSyncResult,
  RuntimeBrandInfo,
  RuntimeUsageDays,
  RuntimeUsageSummaryWithRoles,
  ParsedMcpServerDto,
  SkillPackageInput,
  SkillPackageRead,
  ThinkingSelection,
  WorkspaceDirectoriesBrowseResult
} from '../../features/chat/types.js';

export class ApiError extends Error {
  readonly status: number;
  readonly reasonCode: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    reasonCode: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.reasonCode = reasonCode;
    this.details = details;
  }
}

type Json = Record<string, unknown>;

async function send(
  path: string,
  init: RequestInit = {},
  body?: unknown
): Promise<{ readonly response: Response; readonly parsed: unknown }> {
  const response = await fetch(path, {
    ...init,
    headers: body === undefined ? init.headers : { 'content-type': 'application/json', ...init.headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    credentials: 'same-origin'
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text === '' ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return { response, parsed };
}

function responseError(response: Response, parsed: unknown): ApiError {
  const record = parsed && typeof parsed === 'object' ? (parsed as Json) : {};
  const reasonCode =
    typeof record.error === 'string' && record.error !== ''
      ? record.error
      : `http_${response.status}`;
  const message =
    typeof record.message === 'string' && record.message !== ''
      ? record.message
      : `请求失败（${response.status}）。`;
  const details =
    record.details && typeof record.details === 'object' && !Array.isArray(record.details)
      ? (record.details as Record<string, unknown>)
      : undefined;
  return new ApiError(response.status, reasonCode, message, details);
}

async function request<T>(
  path: string,
  init: RequestInit = {},
  body?: unknown
): Promise<T> {
  const { response, parsed } = await send(path, init, body);
  if (!response.ok) throw responseError(response, parsed);
  if (parsed && typeof parsed === 'object' && 'data' in parsed) {
    return (parsed as { data: T }).data;
  }
  return parsed as T;
}

/**
 * Approval replies require the exact 202 `{data: receipt}` envelope. A bare
 * body, a different success status or an empty response is not a submitted fact.
 */
async function requestApproval(
  path: string,
  init: RequestInit,
  body: unknown
): Promise<ChatApprovalReplyReceipt> {
  const { response, parsed } = await send(path, init, body);
  if (!response.ok) throw responseError(response, parsed);
  if (response.status !== 202) {
    throw new ApiError(
      response.status,
      'approval_reply_unknown',
      `审批响应状态不是 202（${response.status}）。`
    );
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !('data' in parsed) ||
    typeof (parsed as { data?: unknown }).data !== 'object' ||
    (parsed as { data?: unknown }).data === null ||
    Array.isArray((parsed as { data?: unknown }).data)
  ) {
    throw new ApiError(
      response.status,
      'approval_reply_unknown',
      '审批响应缺少 data 回执。'
    );
  }
  return (parsed as { data: ChatApprovalReplyReceipt }).data;
}

/**
 * A local command is accepted only by the exact public 200 `{data: receipt}`
 * envelope. Any other 2xx or bare body is an unconfirmed response, not success.
 */
/**
 * A role switch is accepted only by the exact 200 `{data: receipt}` envelope.
 * The caller still has to bind the receipt to its persisted intent and read
 * the authoritative Chat back; this function never treats the receipt as the
 * current role.
 */
async function requestRoleSwitch(
  path: string,
  body: {
    readonly operationId: string;
    readonly expectedRevision: number;
    readonly roleId: string;
  }
): Promise<ChatRoleSwitchReceipt> {
  const { response, parsed } = await send(path, { method: 'POST' }, body);
  if (!response.ok) throw responseError(response, parsed);
  if (response.status !== 200) {
    throw new ApiError(
      response.status,
      'role_switch_response_invalid',
      `更换智能体响应状态不是 200（${response.status}）。`
    );
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    !('data' in parsed) ||
    typeof (parsed as { data?: unknown }).data !== 'object' ||
    (parsed as { data?: unknown }).data === null ||
    Array.isArray((parsed as { data?: unknown }).data)
  ) {
    throw new ApiError(
      response.status,
      'role_switch_response_invalid',
      '更换智能体响应不是完整的 data 回执。'
    );
  }
  const receipt = (parsed as { data: ChatRoleSwitchReceipt }).data;
  if (
    typeof receipt.operationId !== 'string' ||
    typeof receipt.chatId !== 'string' ||
    (receipt.status !== 'accepted' && receipt.status !== 'duplicate') ||
    typeof receipt.fromRoleId !== 'string' ||
    typeof receipt.toRoleId !== 'string' ||
    !Number.isInteger(receipt.revision) ||
    !Number.isInteger(receipt.targetRoleRevision) ||
    typeof receipt.runtimeId !== 'string'
  ) {
    throw new ApiError(
      response.status,
      'role_switch_response_invalid',
      '更换智能体回执缺少身份或版本字段。'
    );
  }
  return receipt;
}

/**
 * A context restart is accepted only by the exact public 200 `{data: receipt}`
 * envelope. The receipt still has to be bound to the persisted intent and the
 * authoritative Chat/input/boundary readback.
 */
async function requestContextRestart(
  path: string,
  body: ChatContextRestartRequest
): Promise<ChatContextRestartReceipt> {
  const { response, parsed } = await send(path, { method: 'POST' }, body);
  if (!response.ok) throw responseError(response, parsed);
  if (response.status !== 200) {
    throw new ApiError(
      response.status,
      'context_restart_response_invalid',
      `重新开始上下文响应状态不是 200（${response.status}）。`
    );
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    !('data' in parsed) ||
    typeof (parsed as { data?: unknown }).data !== 'object' ||
    (parsed as { data?: unknown }).data === null ||
    Array.isArray((parsed as { data?: unknown }).data)
  ) {
    throw new ApiError(
      response.status,
      'context_restart_response_invalid',
      '重新开始上下文响应不是完整的 data 回执。'
    );
  }
  const receipt = (parsed as { data: ChatContextRestartReceipt }).data;
  const nonEmpty = (value: unknown): value is string =>
    typeof value === 'string' && value !== '';
  if (
    !nonEmpty(receipt.operationId) ||
    !nonEmpty(receipt.chatId) ||
    (receipt.status !== 'accepted' && receipt.status !== 'duplicate') ||
    !Number.isSafeInteger(receipt.revision) ||
    receipt.revision < 1 ||
    typeof receipt.fromNativeSessionRef !== 'object' ||
    receipt.fromNativeSessionRef === null ||
    !nonEmpty(receipt.fromNativeSessionRef.runtimeId) ||
    !nonEmpty(receipt.fromNativeSessionRef.sessionId) ||
    !nonEmpty(receipt.unavailableInputId) ||
    !nonEmpty(receipt.unavailableExecutionId) ||
    !Number.isSafeInteger(receipt.boundarySequence) ||
    receipt.boundarySequence < 1 ||
    !nonEmpty(receipt.roleId) ||
    !nonEmpty(receipt.runtimeId) ||
    !nonEmpty(receipt.directory) ||
    receipt.reasonCode !== 'session_resume_not_found' ||
    receipt.queuePaused !== true ||
    receipt.next !== 'explicit_input_and_resume'
  ) {
    throw new ApiError(
      response.status,
      'context_restart_response_invalid',
      '重新开始上下文回执缺少身份或版本字段。'
    );
  }
  return receipt;
}

async function requestLocalCommand(
  path: string,
  body: { readonly commandId: string; readonly text: string }
): Promise<ChatLocalCommandReceipt> {
  const { response, parsed } = await send(path, { method: 'POST' }, body);
  if (!response.ok) throw responseError(response, parsed);
  if (response.status !== 200) {
    throw new ApiError(
      response.status,
      'local_command_response_invalid',
      `本机命令响应状态不是 200（${response.status}）。`
    );
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 1 ||
    !('data' in parsed) ||
    typeof (parsed as { data?: unknown }).data !== 'object' ||
    (parsed as { data?: unknown }).data === null ||
    Array.isArray((parsed as { data?: unknown }).data)
  ) {
    throw new ApiError(
      response.status,
      'local_command_response_invalid',
      '本机命令响应不是完整的 data 回执。'
    );
  }
  return (parsed as { data: ChatLocalCommandReceipt }).data;
}

async function requestInteractiveTerminal<T>(
  path: string,
  expectedStatus: number,
  parse: (data: unknown) => T | null,
  init: RequestInit = {},
  body?: unknown
): Promise<T> {
  const { response, parsed } = await send(path, init, body);
  if (!response.ok) throw responseError(response, parsed);
  if (response.status !== expectedStatus) {
    throw new ApiError(
      response.status,
      'interactive_terminal_response_invalid',
      `交互终端响应状态不是 ${expectedStatus}（${response.status}）。`
    );
  }
  const envelope = extractStrictDataEnvelope(parsed);
  if (!envelope.ok) {
    throw new ApiError(
      response.status,
      'interactive_terminal_response_invalid',
      '交互终端响应缺少完整的 data 信封。'
    );
  }
  const validated = parse(envelope.data);
  if (validated === null) {
    throw new ApiError(
      response.status,
      'interactive_terminal_response_invalid',
      '交互终端响应字段结构无效。'
    );
  }
  return validated;
}

export function buildInteractiveTerminalEventsUrl(
  terminalId: string,
  viewerId: string
): string {
  return `/api/interactive-terminals/${encodeURIComponent(terminalId)}/events?viewerId=${encodeURIComponent(viewerId)}`;
}

/**
 * Best-effort release on page unload only when this view currently holds the
 * control lease; never closes or kills the background terminal process.
 */
export function releaseInteractiveTerminalControlKeepalive(
  terminalId: string,
  input: InteractiveTerminalReleaseControlRequest
): void {
  try {
    void fetch(`/api/interactive-terminals/${encodeURIComponent(terminalId)}/control/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
      credentials: 'same-origin',
      keepalive: true
    }).catch(() => undefined);
  } catch {
    // Unload best-effort only; backend SSE disconnect grace releases the lease.
  }
}

export const RUNTIME_STATUS_CACHE_TTL_MS = 300_000;

export function isMatchingCachedRuntimeStatus(
  cached: RuntimeNativeStatus | undefined | null,
  runtime: Pick<RuntimeInstallation, 'runtimeId' | 'executablePath' | 'version'> | undefined | null
): cached is RuntimeNativeStatus {
  if (!cached || !runtime) return false;
  return (
    cached.runtimeId === runtime.runtimeId &&
    cached.executablePath === runtime.executablePath &&
    cached.executableVersion === runtime.version
  );
}

export function isCachedRuntimeStatusExpired(
  cached: Pick<RuntimeNativeStatus, 'checkedAt'>,
  nowMs = Date.now()
): boolean {
  const checkedMs = Date.parse(cached.checkedAt);
  return !Number.isFinite(checkedMs) || nowMs - checkedMs >= RUNTIME_STATUS_CACHE_TTL_MS;
}

type RuntimeNativeStatusListener = (status: RuntimeNativeStatus) => void;
const runtimeNativeStatusListeners = new Set<RuntimeNativeStatusListener>();

export function publishRuntimeNativeStatus(status: RuntimeNativeStatus): void {
  for (const listener of runtimeNativeStatusListeners) {
    listener(status);
  }
}

export function subscribeRuntimeNativeStatus(
  listener: RuntimeNativeStatusListener
): () => void {
  runtimeNativeStatusListeners.add(listener);
  return () => {
    runtimeNativeStatusListeners.delete(listener);
  };
}

export const chatApi = {
  runLocalCommand: (
    chatId: string,
    input: { readonly commandId: string; readonly text: string }
  ) =>
    requestLocalCommand(`/api/chats/${chatId}/local-commands`, {
      commandId: input.commandId,
      text: input.text
    }),
  listChats: (includeArchived = false) =>
    request<readonly ChatSummary[]>(`/api/chats${includeArchived ? '?includeArchived=1' : ''}`),
  getChat: (chatId: string) => request<ChatSummary>(`/api/chats/${chatId}`),
  createChat: (input: {
    roleId: string;
    directory?: string;
    permissionMode?: ExecutionPermissionMode;
  }) => request<ChatSummary>('/api/chats', { method: 'POST' }, input),
  browseWorkspaceDirectories: (dirPath?: string, signal?: AbortSignal) => {
    const query =
      dirPath === undefined || dirPath === ''
        ? ''
        : `?path=${encodeURIComponent(dirPath)}`;
    return request<WorkspaceDirectoriesBrowseResult>(
      `/api/workspace-directories${query}`,
      { signal }
    );
  },
  compactChat: async (chatId: string, operationId: string): Promise<ChatCompactReceipt> => {
    const { response, parsed } = await send(
      `/api/chats/${encodeURIComponent(chatId)}/compact`,
      { method: 'POST' },
      { operationId }
    );
    if (
      response.status === 409 &&
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      'data' in parsed
    ) {
      const envelope = parsed as { error?: unknown; data?: unknown };
      const data = envelope.data;
      if (
        data !== null &&
        typeof data === 'object' &&
        !Array.isArray(data) &&
        (data as { status?: unknown }).status === 'unconfirmed' &&
        (data as { operationId?: unknown }).operationId === operationId &&
        (data as { chatId?: unknown }).chatId === chatId &&
        typeof (data as { nativeSessionRef?: unknown }).nativeSessionRef === 'object' &&
        (data as { nativeSessionRef?: unknown }).nativeSessionRef !== null
      ) {
        const receipt = data as ChatCompactReceipt;
        const topReason =
          typeof envelope.error === 'string' && envelope.error !== ''
            ? envelope.error
            : undefined;
        return receipt.reasonCode === undefined && topReason !== undefined
          ? { ...receipt, reasonCode: topReason }
          : receipt;
      }
    }
    if (!response.ok) throw responseError(response, parsed);
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !('data' in parsed) ||
      typeof (parsed as { data?: unknown }).data !== 'object' ||
      (parsed as { data?: unknown }).data === null
    ) {
      throw new ApiError(
        response.status,
        'compaction_response_invalid',
        '上下文压缩响应缺少完整的 data 回执。'
      );
    }
    return (parsed as { data: ChatCompactReceipt }).data;
  },
  renameChat: (chatId: string, input: { expectedRevision: number; title: string }) =>
    request<ChatSummary>(`/api/chats/${chatId}`, { method: 'PATCH' }, input),
  archiveChat: (chatId: string, expectedRevision: number) =>
    request<ChatSummary>(`/api/chats/${chatId}/archive`, { method: 'POST' }, { expectedRevision }),
  switchChatRole: (
    chatId: string,
    input: {
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly roleId: string;
    }
  ) => requestRoleSwitch(`/api/chats/${chatId}/role`, input),
  restartContext: (chatId: string, input: ChatContextRestartRequest) =>
    requestContextRestart(`/api/chats/${chatId}/context-restart`, input),
  listInputs: (chatId: string, afterOrder = 0, limit = 200, signal?: AbortSignal) =>
    request<readonly ChatInput[]>(
      `/api/chats/${chatId}/inputs?afterOrder=${afterOrder}&limit=${limit}`,
      { signal }
    ),
  getInput: (chatId: string, inputId: string) =>
    request<ChatInput>(`/api/chats/${chatId}/inputs/${inputId}`),
  getProjectContext: (chatId: string) =>
    request<ChatProjectContext>(`/api/chats/${chatId}/project-context`),
  getDirectorySuggestions: (chatId: string, signal?: AbortSignal) =>
    request<ChatDirectorySuggestions>(
      `/api/chats/${chatId}/directory-suggestions`,
      { signal }
    ),
  getChatWorkspace: (chatId: string, signal?: AbortSignal) =>
    request<ChatWorkspaceSummary>(
      `/api/chats/${encodeURIComponent(chatId)}/workspace`,
      { signal }
    ),
  getChatWorkspaceTree: (
    chatId: string,
    relativePath = '',
    signal?: AbortSignal
  ) => {
    const query =
      relativePath === '' ? '' : `?path=${encodeURIComponent(relativePath)}`;
    return request<ChatWorkspaceTreeResult>(
      `/api/chats/${encodeURIComponent(chatId)}/workspace/tree${query}`,
      { signal }
    );
  },
  getLocalApps: (signal?: AbortSignal) =>
    request<LocalAppsResult>('/api/local-apps', { signal }),
  openLocalWorkspaceTarget: (
    chatId: string,
    input: OpenLocalWorkspaceTargetRequest
  ) =>
    request<OpenLocalWorkspaceTargetReceipt>(
      `/api/chats/${encodeURIComponent(chatId)}/workspace/open-local`,
      { method: 'POST' },
      input
    ),
  getChatWorkspaceFilePreviewText: (
    chatId: string,
    relativePath: string,
    signal?: AbortSignal
  ) =>
    request<ChatWorkspaceTextPreview>(
      `/api/chats/${encodeURIComponent(chatId)}/workspace/file-preview?path=${encodeURIComponent(relativePath)}`,
      { signal }
    ),
  uploadAttachment: (
    chatId: string,
    input: { clientUploadId: string; filename: string; blob: Blob }
  ) =>
    request<ChatAttachment>(`/api/chats/${chatId}/attachments`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-client-upload-id': input.clientUploadId,
        'x-filename': encodeURIComponent(input.filename)
      },
      body: input.blob
    }),
  getAttachment: (chatId: string, clientUploadId: string) =>
    request<ChatAttachment>(
      `/api/chats/${chatId}/attachments?clientUploadId=${encodeURIComponent(clientUploadId)}`,
      { method: 'GET' }
    ),
  submitInput: (
    chatId: string,
    input: {
      inputId: string;
      kind: 'message' | 'directory_command';
      text: string;
      projectRefs?: readonly ChatProjectRef[];
      attachmentIds?: readonly string[];
    }
  ) =>
    request<{
      inputId: string;
      chatId: string;
      status: 'accepted' | 'duplicate' | 'rejected';
      input?: ChatInput;
      reasonCode?: string;
    }>(`/api/chats/${chatId}/inputs`, { method: 'POST' }, input),
  editInput: (
    chatId: string,
    inputId: string,
    input: {
      expectedRevision: number;
      text: string;
      projectRefs?: readonly ChatProjectRef[];
      attachmentIds?: readonly string[];
    }
  ) =>
    request<ChatInput>(`/api/chats/${chatId}/inputs/${inputId}`, { method: 'PATCH' }, input),
  withdrawInput: (chatId: string, inputId: string, expectedRevision: number) =>
    request<ChatInput>(
      `/api/chats/${chatId}/inputs/${inputId}/withdraw`,
      { method: 'POST' },
      { expectedRevision }
    ),
  interruptAndSend: (
    chatId: string,
    inputId: string,
    input: { operationId: string; expectedCurrentInputId: string }
  ) =>
    request<ChatInterruptAndSendReceipt>(
      `/api/chats/${chatId}/inputs/${inputId}/interrupt-and-send`,
      { method: 'POST' },
      input
    ),
  getExecution: (executionId: string) =>
    request<ExecutionSnapshot>(`/api/executions/${executionId}`),
  getChatTurnSnapshot: (
    chatId: string,
    executionId: string,
    signal?: AbortSignal
  ) =>
    request<ChatTurnSnapshot>(
      `/api/chats/${chatId}/executions/${executionId}/turn-snapshot`,
      { signal }
    ),
  getRecords: (chatId: string, afterSequence = 0, limit = 200, signal?: AbortSignal) =>
    request<ChatRecordsPage>(
      `/api/chats/${chatId}/records?after=${afterSequence}&limit=${limit}`,
      { signal }
    ),
  stop: (chatId: string, operationId: string) =>
    request<{ operationId: string; status: string; reasonCode?: string }>(
      `/api/chats/${chatId}/stop`,
      { method: 'POST' },
      { operationId }
    ),
  resume: (chatId: string) =>
    request<{ chatId: string; queuePaused: false; revision: number }>(
      `/api/chats/${chatId}/resume`,
      { method: 'POST' },
      {}
    ),
  updateSettings: (
    chatId: string,
    input: {
      expectedRevision: number;
      model?: ModelSelection | null;
      thinking?: ThinkingSelection | null;
      permissionMode?: ExecutionPermissionMode | null;
    }
  ) => request<ChatSummary>(`/api/chats/${chatId}/settings`, { method: 'PUT' }, input),
  reconcile: (chatId: string) =>
    request<ChatSummary>(`/api/chats/${chatId}/reconcile`, { method: 'POST' }, {}),
  listRoles: (includeArchived = false) =>
    request<readonly RoleSummary[]>(`/api/roles${includeArchived ? '?includeArchived=true' : ''}`),
  getRole: (roleId: string, revision?: number) =>
    request<RoleSummary>(
      `/api/roles/${encodeURIComponent(roleId)}${revision === undefined ? '' : `?revision=${revision}`}`
    ),
  createRole: (draft: RoleDraft) =>
    request<RoleSummary>('/api/roles', { method: 'POST' }, draft),
  updateRole: (roleId: string, expectedRevision: number, draft: RoleDraft) =>
    request<RoleSummary>(`/api/roles/${encodeURIComponent(roleId)}`, { method: 'PATCH' }, {
      expectedRevision,
      ...draft
    }),
  runtimeBrands: () =>
    request<Readonly<Record<string, RuntimeBrandInfo>>>('/api/runtime-brands'),
  listHostDiscoveredSkills: () =>
    request<readonly DiscoveredHostSkill[]>('/api/skills/host-discovered'),
  importHostSkills: (body: {
    readonly keys: readonly string[];
    readonly roleId?: string;
    readonly syncMountedRoles?: boolean;
  }) => request<ImportHostSkillsResult>('/api/skills/import-host', { method: 'POST' }, body),
  parseMcpJson: (body: { readonly json: string; readonly fallbackName?: string }) =>
    request<{ readonly servers: readonly ParsedMcpServerDto[] }>(
      '/api/mcp/parse-json',
      { method: 'POST' },
      body
    ),
  formatMcpJson: (body: {
    readonly servers: readonly { readonly name: string; readonly definition: McpDefinition }[];
  }) => request<{ readonly json: string }>('/api/mcp/format-json', { method: 'POST' }, body),
  probeMcp: (
    body: {
      readonly resourceId?: string;
      readonly revision?: number;
      readonly definition?: McpDefinition;
      readonly timeoutMs?: number;
    },
    signal?: AbortSignal
  ) =>
    request<McpProbeResult>(
      '/api/mcp/probe',
      { method: 'POST', ...(signal === undefined ? {} : { signal }) },
      body
    ),
  archiveRole: (roleId: string, expectedRevision: number) =>
    request<RoleSummary>(`/api/roles/${encodeURIComponent(roleId)}/archive`, { method: 'POST' }, {
      expectedRevision
    }),
  resolveRole: (roleId: string, revision: number) =>
    request<ResolvedExecutionAssignment>(`/api/roles/${encodeURIComponent(roleId)}/resolve`, {
      method: 'POST'
    }, { revision }),
  listRuntimeConfigs: (includeArchived = false) =>
    request<readonly RuntimeConfigSummary[]>(
      `/api/runtime-configs${includeArchived ? '?includeArchived=true' : ''}`
    ),
  getRuntimeConfig: (runtimeConfigId: string, revision?: number) =>
    request<RuntimeConfigSummary>(
      `/api/runtime-configs/${encodeURIComponent(runtimeConfigId)}${revision === undefined ? '' : `?revision=${revision}`}`
    ),
  createRuntimeConfig: (draft: RuntimeConfigDraft) =>
    request<RuntimeConfigSummary>('/api/runtime-configs', { method: 'POST' }, draft),
  updateRuntimeConfig: (
    runtimeConfigId: string,
    expectedRevision: number,
    draft: RuntimeConfigDraft
  ) =>
    request<RuntimeConfigSummary>(
      `/api/runtime-configs/${encodeURIComponent(runtimeConfigId)}`,
      { method: 'PATCH' },
      { expectedRevision, ...draft }
    ),
  archiveRuntimeConfig: (runtimeConfigId: string, expectedRevision: number) =>
    request<RuntimeConfigSummary>(
      `/api/runtime-configs/${encodeURIComponent(runtimeConfigId)}/archive`,
      { method: 'POST' },
      { expectedRevision }
    ),
  listCredentials: (includeRevoked = false) =>
    request<readonly CredentialSummary[]>(
      `/api/credentials${includeRevoked ? '?includeRevoked=true' : ''}`
    ),
  createCredential: (draft: {
    alias: string;
    source?: string;
    secret?: string;
    usage?: CredentialUsage;
    providerId?: string;
  }) => {
    const trimmedProvider = draft.providerId?.trim();
    const payload =
      trimmedProvider === undefined || trimmedProvider === ''
        ? {
            alias: draft.alias,
            ...(draft.source === undefined ? {} : { source: draft.source }),
            ...(draft.secret === undefined ? {} : { secret: draft.secret }),
            ...(draft.usage === undefined ? {} : { usage: draft.usage })
          }
        : {
            alias: draft.alias,
            ...(draft.source === undefined ? {} : { source: draft.source }),
            ...(draft.secret === undefined ? {} : { secret: draft.secret }),
            ...(draft.usage === undefined ? {} : { usage: draft.usage }),
            providerId: trimmedProvider
          };
    return request<CredentialSummary>('/api/credentials', { method: 'POST' }, payload);
  },
  rotateCredential: (credentialId: string, expectedVersion: number, secret: string) =>
    request<CredentialSummary>(
      `/api/credentials/${encodeURIComponent(credentialId)}/secret`,
      { method: 'PUT' },
      { expectedVersion, secret }
    ),
  revokeCredential: (credentialId: string, expectedVersion: number) =>
    request<CredentialSummary>(
      `/api/credentials/${encodeURIComponent(credentialId)}/revoke`,
      { method: 'POST' },
      { expectedVersion }
    ),
  listMemoryConnections: (includeArchived = false) =>
    request<readonly MemoryConnectionSummary[]>(
      `/api/memory-connections${includeArchived ? '?includeArchived=true' : ''}`
    ),
  createMemoryConnection: (draft: MemoryConnectionDraft) =>
    request<MemoryConnectionSummary>('/api/memory-connections', { method: 'POST' }, draft),
  getMemoryConnection: (resourceId: string) =>
    request<MemoryConnectionSummary>(
      `/api/memory-connections/${encodeURIComponent(resourceId)}`
    ),
  archiveMemoryConnection: (resourceId: string, expectedRevision: number) =>
    request<MemoryConnectionSummary>(
      `/api/memory-connections/${encodeURIComponent(resourceId)}/archive`,
      { method: 'POST' },
      { expectedRevision }
    ),
  listResources: (includeArchived = false) =>
    request<readonly ResourceSummary[]>(
      `/api/resources${includeArchived ? '?includeArchived=true' : ''}`
    ),
  createResource: (draft: ResourceDraftInput) =>
    request<ResourceSummary>('/api/resources', { method: 'POST' }, draft),
  updateResource: (
    resourceId: string,
    expectedRevision: number,
    draft: ResourceDraftInput
  ) =>
    request<ResourceSummary>(
      `/api/resources/${encodeURIComponent(resourceId)}`,
      { method: 'PATCH' },
      { expectedRevision, ...draft }
    ),
  getResource: (resourceId: string, revision?: number, signal?: AbortSignal) =>
    request<ResourceSummary>(
      `/api/resources/${encodeURIComponent(resourceId)}${revision === undefined ? '' : `?revision=${revision}`}`,
      signal ? { signal } : undefined
    ),
  archiveResource: (resourceId: string, expectedRevision: number) =>
    request<ResourceSummary>(
      `/api/resources/${encodeURIComponent(resourceId)}/archive`,
      { method: 'POST' },
      { expectedRevision }
    ),
  getSkillPackage: (
    resourceId: string,
    revision: number,
    roleId?: string,
    signal?: AbortSignal
  ) => {
    const query = new URLSearchParams({ revision: String(revision) });
    if (roleId !== undefined) query.set('roleId', roleId);
    return request<SkillPackageRead>(
      `/api/resources/${encodeURIComponent(resourceId)}/package?${query.toString()}`,
      signal ? { signal } : undefined
    );
  },
  saveSkillPackage: (
    resourceId: string,
    expectedRevision: number,
    input: { readonly roleId?: string; readonly package: SkillPackageInput }
  ) =>
    request<ResourceSummary>(
      `/api/resources/${encodeURIComponent(resourceId)}/package`,
      { method: 'PUT' },
      {
        expectedRevision,
        ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
        package: input.package
      }
    ),
  getMcpDefinition: (resourceId: string, revision: number, roleId?: string) => {
    const query = new URLSearchParams({ revision: String(revision) });
    if (roleId !== undefined) query.set('roleId', roleId);
    return request<McpDefinitionRead>(
      `/api/resources/${encodeURIComponent(resourceId)}/package?${query.toString()}`
    );
  },
  saveMcpDefinition: (
    resourceId: string,
    expectedRevision: number,
    input: { readonly roleId?: string; readonly definition: McpDefinition }
  ) =>
    request<ResourceSummary>(
      `/api/resources/${encodeURIComponent(resourceId)}/package`,
      { method: 'PUT' },
      {
        expectedRevision,
        ...(input.roleId === undefined ? {} : { roleId: input.roleId }),
        package: input.definition
      }
    ),
  getPreparationResources: (preparationId: string) =>
    request<PreparationResources>(
      `/api/preparations/${encodeURIComponent(preparationId)}/resources`
    ),
  listRuntimes: () => request<readonly RuntimeInstallation[]>('/api/runtimes'),
  listRuntimesWithPreferences: async (): Promise<RuntimeListWithPreferences> => {
    const { response, parsed } = await send('/api/runtimes');
    if (!response.ok) throw responseError(response, parsed);
    if (Array.isArray(parsed)) {
      return {
        installations: parsed as readonly RuntimeInstallation[],
        preferences: {}
      };
    }
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !Array.isArray((parsed as { data?: unknown }).data)
    ) {
      throw new ApiError(
        response.status,
        'runtimes_response_invalid',
        '运行时目录响应缺少合法的 data 数组。'
      );
    }
    const record = parsed as { data: readonly RuntimeInstallation[]; preferences?: unknown };
    const preferences: Record<string, string> = {};
    if (
      record.preferences &&
      typeof record.preferences === 'object' &&
      !Array.isArray(record.preferences)
    ) {
      for (const [kind, runtimeId] of Object.entries(
        record.preferences as Record<string, unknown>
      )) {
        if (typeof runtimeId === 'string' && runtimeId.trim() !== '') {
          preferences[kind] = runtimeId.trim();
        }
      }
    }
    return { installations: record.data, preferences };
  },
  syncRuntimes: () =>
    request<RuntimeSyncResult>('/api/runtimes/sync', { method: 'POST' }, {}),
  setPreferredRuntime: (kind: string, runtimeId: string) =>
    request<RuntimePreferenceUpdateResult>(
      `/api/runtimes/preferences/${encodeURIComponent(kind)}`,
      { method: 'PUT' },
      { runtimeId }
    ),
  discoverRuntimes: () => request<RuntimeDiscoveryResult>('/api/runtime-discovery'),
  registerRuntime: (executablePath: string, kind?: string) =>
    request<RuntimeInstallation>(
      '/api/runtimes',
      { method: 'POST' },
      kind === undefined || kind.trim() === ''
        ? { executablePath }
        : { executablePath, kind: kind.trim() }
    ),
  getRuntime: (runtimeId: string) =>
    request<RuntimeInstallation>(`/api/runtimes/${encodeURIComponent(runtimeId)}`),
  runtimeUsage: (
    runtimeId: string,
    days: RuntimeUsageDays = 30,
    signal?: AbortSignal
  ) =>
    request<RuntimeUsageSummaryWithRoles>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/usage?days=${days}`,
      signal ? { signal } : {}
    ),
  runtimeKindUsage: (
    kind: string,
    days: RuntimeUsageDays = 30,
    signal?: AbortSignal
  ) =>
    request<RuntimeUsageSummaryWithRoles>(
      `/api/runtimes/kinds/${encodeURIComponent(kind)}/usage?days=${days}`,
      signal ? { signal } : {}
    ),
  nativeStatus: (
    runtimeId: string,
    providerId?: string,
    options?: { readonly refresh?: boolean }
  ) => {
    const params = new URLSearchParams();
    if (providerId !== undefined && providerId.trim() !== '') {
      params.set('providerId', providerId.trim());
    }
    if (options?.refresh === true) {
      params.set('refresh', '1');
    }
    const qs = params.toString();
    return request<RuntimeNativeStatus>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/auth-status${qs === '' ? '' : `?${qs}`}`
    );
  },
  startAgentBuilderTurn: (input: AgentBuilderTurnStartRequest) =>
    request<AgentBuilderTurnStartReceipt>(
      '/api/agent-builder/turns',
      { method: 'POST' },
      input
    ),
  getAgentBuilderTurn: (executionId: string, signal?: AbortSignal) =>
    request<AgentBuilderTurnSnapshot>(
      `/api/agent-builder/turns/${encodeURIComponent(executionId)}`,
      signal ? { signal } : {}
    ),
  interruptAgentBuilderTurn: (executionId: string, operationId: string) =>
    request<unknown>(
      `/api/agent-builder/turns/${encodeURIComponent(executionId)}/interrupt`,
      { method: 'POST' },
      { operationId }
    ),
  openRuntimeLogin: (runtimeId: string, providerId?: string) =>
    request<RuntimeLoginActionResult>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/login`,
      { method: 'POST' },
      providerId === undefined || providerId.trim() === ''
        ? {}
        : { providerId: providerId.trim() }
    ),
  inspectModel: (runtimeId: string, input: ModelInspectionRequest) =>
    request<RuntimeModelInspection>(
      `/api/runtimes/${encodeURIComponent(runtimeId)}/model-inspection`,
      { method: 'POST' },
      input
    ),
  replyApproval: (
    chatId: string,
    requestId: string,
    input: {
      operationId: string;
      executionId: string;
      expectedCurrentInputId: string;
      decision: 'once' | 'reject';
    }
  ) =>
    requestApproval(
      `/api/chats/${chatId}/approvals/${encodeURIComponent(requestId)}/reply`,
      { method: 'POST' },
      input
    ),
  listInteractiveTerminals: (signal?: AbortSignal) =>
    requestInteractiveTerminal<readonly InteractiveTerminalSnapshot[]>(
      '/api/interactive-terminals',
      200,
      parseInteractiveTerminalList,
      { method: 'GET', ...(signal ? { signal } : {}) }
    ),
  getInteractiveTerminal: (terminalId: string, signal?: AbortSignal) =>
    requestInteractiveTerminal<InteractiveTerminalSnapshot>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}`,
      200,
      parseInteractiveTerminalSnapshot,
      { method: 'GET', ...(signal ? { signal } : {}) }
    ),
  createInteractiveTerminal: (input: InteractiveTerminalCreateRequest) =>
    requestInteractiveTerminal<InteractiveTerminalSnapshot>(
      '/api/interactive-terminals',
      201,
      parseInteractiveTerminalSnapshot,
      { method: 'POST' },
      input
    ),
  readInteractiveTerminalScreen: (terminalId: string, signal?: AbortSignal) =>
    requestInteractiveTerminal<InteractiveTerminalScreenSnapshot>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/screen`,
      200,
      parseInteractiveTerminalScreen,
      { method: 'GET', ...(signal ? { signal } : {}) }
    ),
  acquireInteractiveTerminalControl: (
    terminalId: string,
    input: InteractiveTerminalAcquireControlRequest
  ) =>
    requestInteractiveTerminal<InteractiveTerminalSnapshot>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/control/acquire`,
      200,
      parseInteractiveTerminalSnapshot,
      { method: 'POST' },
      input
    ),
  releaseInteractiveTerminalControl: (
    terminalId: string,
    input: InteractiveTerminalReleaseControlRequest
  ) =>
    requestInteractiveTerminal<InteractiveTerminalSnapshot>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/control/release`,
      200,
      parseInteractiveTerminalSnapshot,
      { method: 'POST' },
      input
    ),
  sendInteractiveTerminalInput: (
    terminalId: string,
    input: InteractiveTerminalInputRequest
  ) =>
    requestInteractiveTerminal<InteractiveTerminalWriteReceipt>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/input`,
      200,
      parseInteractiveTerminalWriteReceipt,
      { method: 'POST' },
      input
    ),
  sendInteractiveTerminalKeys: (
    terminalId: string,
    input: InteractiveTerminalKeysRequest
  ) =>
    requestInteractiveTerminal<InteractiveTerminalWriteReceipt>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/keys`,
      200,
      parseInteractiveTerminalWriteReceipt,
      { method: 'POST' },
      input
    ),
  interruptInteractiveTerminal: (
    terminalId: string,
    input: InteractiveTerminalInterruptRequest
  ) =>
    requestInteractiveTerminal<InteractiveTerminalWriteReceipt>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/interrupt`,
      200,
      parseInteractiveTerminalWriteReceipt,
      { method: 'POST' },
      input
    ),
  resizeInteractiveTerminal: (
    terminalId: string,
    input: InteractiveTerminalResizeRequest
  ) =>
    requestInteractiveTerminal<InteractiveTerminalWriteReceipt>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/resize`,
      200,
      parseInteractiveTerminalWriteReceipt,
      { method: 'POST' },
      input
    ),
  recreateInteractiveTerminal: (
    terminalId: string,
    input: InteractiveTerminalRecreateRequest
  ) =>
    requestInteractiveTerminal<InteractiveTerminalSnapshot>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/recreate`,
      200,
      parseInteractiveTerminalSnapshot,
      { method: 'POST' },
      input
    ),
  closeInteractiveTerminal: (terminalId: string) =>
    requestInteractiveTerminal<InteractiveTerminalSnapshot>(
      `/api/interactive-terminals/${encodeURIComponent(terminalId)}/close`,
      200,
      parseInteractiveTerminalSnapshot,
      { method: 'POST' },
      {}
    )
};

export function chatWorkspaceFilePreviewUrl(
  chatId: string,
  relativePath: string
): string {
  return `/api/chats/${encodeURIComponent(chatId)}/workspace/file-preview?path=${encodeURIComponent(relativePath)}`;
}

export async function listAllInputs(
  chatId: string,
  signal?: AbortSignal
): Promise<readonly ChatInput[]> {
  const all: ChatInput[] = [];
  let cursor = 0;
  for (;;) {
    const rows = await chatApi.listInputs(chatId, cursor, 200, signal);
    all.push(...rows);
    if (rows.length < 200) return all;
    const next = Math.max(...rows.map((row) => row.queueOrder));
    if (!Number.isInteger(next) || next <= cursor) throw new Error('输入分页没有前进。');
    cursor = next;
  }
}

export async function listAllRecords(
  chatId: string,
  signal?: AbortSignal
): Promise<readonly ChatRecord[]> {
  const all: ChatRecord[] = [];
  let cursor = 0;
  for (;;) {
    const result = await chatApi.getRecords(chatId, cursor, 200, signal);
    all.push(...result.records);
    if (!result.hasMore) return all;
    if (!Number.isInteger(result.nextSequence) || result.nextSequence <= cursor) {
      throw new Error('记录分页没有前进。');
    }
    cursor = result.nextSequence;
  }
}
