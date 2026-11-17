import type {
  ChatInput,
  ChatRecord,
  ChatRecordsPage,
  ChatSummary,
  ExecutionSnapshot,
  ModelSelection,
  RoleSummary,
  RuntimeConfigSummary,
  ThinkingSelection
} from '../../features/chat/types.js';

export class ApiError extends Error {
  readonly status: number;
  readonly reasonCode: string;

  constructor(status: number, reasonCode: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.reasonCode = reasonCode;
  }
}

type Json = Record<string, unknown>;

async function request<T>(
  path: string,
  init: RequestInit = {},
  body?: unknown
): Promise<T> {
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
  if (!response.ok) {
    const record = parsed && typeof parsed === 'object' ? (parsed as Json) : {};
    const reasonCode =
      typeof record.error === 'string' && record.error !== ''
        ? record.error
        : `http_${response.status}`;
    const message =
      typeof record.message === 'string' && record.message !== ''
        ? record.message
        : `请求失败（${response.status}）。`;
    throw new ApiError(response.status, reasonCode, message);
  }
  if (parsed && typeof parsed === 'object' && 'data' in parsed) {
    return (parsed as { data: T }).data;
  }
  return parsed as T;
}

export const chatApi = {
  listChats: (includeArchived = false) =>
    request<readonly ChatSummary[]>(`/api/chats${includeArchived ? '?includeArchived=1' : ''}`),
  getChat: (chatId: string) => request<ChatSummary>(`/api/chats/${chatId}`),
  createChat: (input: { roleId: string; directory?: string }) =>
    request<ChatSummary>('/api/chats', { method: 'POST' }, input),
  renameChat: (chatId: string, input: { expectedRevision: number; title: string }) =>
    request<ChatSummary>(`/api/chats/${chatId}`, { method: 'PATCH' }, input),
  archiveChat: (chatId: string, expectedRevision: number) =>
    request<ChatSummary>(`/api/chats/${chatId}/archive`, { method: 'POST' }, { expectedRevision }),
  listInputs: (chatId: string, afterOrder = 0, limit = 200, signal?: AbortSignal) =>
    request<readonly ChatInput[]>(
      `/api/chats/${chatId}/inputs?afterOrder=${afterOrder}&limit=${limit}`,
      { signal }
    ),
  getInput: (chatId: string, inputId: string) =>
    request<ChatInput>(`/api/chats/${chatId}/inputs/${inputId}`),
  submitInput: (chatId: string, input: { inputId: string; kind: 'message'; text: string }) =>
    request<{ inputId: string; status: string; input?: ChatInput; reasonCode?: string }>(
      `/api/chats/${chatId}/inputs`,
      { method: 'POST' },
      input
    ),
  editInput: (chatId: string, inputId: string, input: { expectedRevision: number; text: string }) =>
    request<ChatInput>(`/api/chats/${chatId}/inputs/${inputId}`, { method: 'PATCH' }, input),
  withdrawInput: (chatId: string, inputId: string, expectedRevision: number) =>
    request<ChatInput>(
      `/api/chats/${chatId}/inputs/${inputId}/withdraw`,
      { method: 'POST' },
      { expectedRevision }
    ),
  getExecution: (executionId: string) =>
    request<ExecutionSnapshot>(`/api/executions/${executionId}`),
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
    }
  ) => request<ChatSummary>(`/api/chats/${chatId}/settings`, { method: 'PUT' }, input),
  reconcile: (chatId: string) =>
    request<ChatSummary>(`/api/chats/${chatId}/reconcile`, { method: 'POST' }, {}),
  listRoles: () => request<readonly RoleSummary[]>('/api/roles'),
  listRuntimeConfigs: () =>
    request<readonly RuntimeConfigSummary[]>('/api/runtime-configs'),
  replyApproval: (
    executionId: string,
    requestId: string,
    input: { operationId: string; decision: 'once' | 'always' | 'reject' }
  ) =>
    request<void>(
      `/api/executions/${executionId}/approvals/${encodeURIComponent(requestId)}/reply`,
      { method: 'POST' },
      input
    )
};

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
