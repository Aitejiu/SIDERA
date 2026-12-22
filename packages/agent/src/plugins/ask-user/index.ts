import { randomUUID } from 'node:crypto';
import type { AgentPlugin } from '../../contracts/index.js';
import {
  startLocalHttpMcpServer,
  type LocalHttpMcpServer
} from '../../mcp/local-http-mcp-server.js';

export interface AskUserQuestion {
  readonly id?: string;
  readonly question: string;
  readonly options?: readonly string[];
  readonly multiSelect?: boolean;
}

export interface AskUserRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly questions: readonly AskUserQuestion[];
}

export interface AskUserResponse {
  readonly answers: Readonly<Record<string, string | readonly string[]>>;
}

export interface AskUserPluginOptions {
  readonly handler?: (request: AskUserRequest) => AskUserResponse | Promise<AskUserResponse>;
  readonly timeoutMs?: number;
  readonly serverName?: string;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function normalizeQuestions(raw: unknown): AskUserQuestion[] {
  if (!Array.isArray(raw)) return [];
  const questions: AskUserQuestion[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.question !== 'string' || record.question.trim().length === 0) continue;
    const options = Array.isArray(record.options)
      ? record.options.filter((entry): entry is string => typeof entry === 'string')
      : undefined;
    questions.push({
      ...(typeof record.id === 'string' && record.id.length > 0 ? { id: record.id } : {}),
      question: record.question,
      ...(options && options.length > 0 ? { options } : {}),
      ...(typeof record.multiSelect === 'boolean' ? { multiSelect: record.multiSelect } : {})
    });
  }
  return questions;
}

function formatAnswers(request: AskUserRequest, response: AskUserResponse): string {
  const lines = request.questions.map((question, index) => {
    const key = question.id ?? `q${index + 1}`;
    const rawAnswer =
      response.answers[key] ??
      (question.id !== undefined ? response.answers[question.id] : undefined) ??
      response.answers[question.question] ??
      response.answers[String(index)] ??
      '(no answer)';
    const text = Array.isArray(rawAnswer) ? rawAnswer.join(', ') : String(rawAnswer);
    return `${key}: ${question.question} => ${text}`;
  });
  return `User answers (${request.requestId}):\n${lines.join('\n')}`;
}

export function createAskUserPlugin(options: AskUserPluginOptions = {}): AgentPlugin {
  const serverName = options.serverName ?? 'sidera_ask_user';
  const timeoutMs = options.timeoutMs ?? 300_000;
  const servers = new Map<string, LocalHttpMcpServer>();
  let counter = 0;

  const closeSessionServer = async (sessionId: string): Promise<void> => {
    const current = servers.get(sessionId);
    servers.delete(sessionId);
    if (current) await current.close();
  };

  return {
    id: 'ask-user',

    async onBeforeMount(ctx) {
      const sessionId = ctx.sessionId;
      await closeSessionServer(sessionId);
      const server = await startLocalHttpMcpServer({
        name: serverName,
        version: '0.2.0',
        tools: [
          {
            name: 'ask_user',
            description: 'Ask the user one or more structured questions and wait for answers.',
            inputSchema: {
              type: 'object',
              properties: {
                questions: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      question: { type: 'string' },
                      options: { type: 'array', items: { type: 'string' } },
                      multiSelect: { type: 'boolean' }
                    },
                    required: ['question']
                  }
                }
              },
              required: ['questions']
            }
          }
        ],
        async callTool(name, args) {
          if (name !== 'ask_user') {
            return { text: `Unknown tool: ${name}`, isError: true };
          }
          const questions = normalizeQuestions(args.questions);
          if (questions.length === 0) {
            return { text: 'ask_user requires a non-empty questions array', isError: true };
          }
          const requestId = `ask-${sessionId}-${++counter}-${randomUUID().slice(0, 8)}`;
          const request: AskUserRequest = {
            requestId,
            sessionId,
            questions
          };
          if (options.handler) {
            const handler = options.handler;
            const response = await withTimeout(
              Promise.resolve().then(() => handler(request)),
              timeoutMs,
              'ask_user handler'
            );
            return { text: formatAnswers(request, response) };
          }
          if (typeof ctx.waitForUserQuestion !== 'function') {
            return { text: 'Host does not support interactive user questions', isError: true };
          }
          const controller = new AbortController();
          try {
            const answers = await withTimeout(
              ctx.waitForUserQuestion({
                requestId,
                questions,
                signal: controller.signal
              }),
              timeoutMs,
              'ask_user handler'
            );
            return { text: formatAnswers(request, { answers }) };
          } finally {
            controller.abort();
          }
        }
      });
      servers.set(sessionId, server);
      ctx.addMcpServer(server.toMcpServerConfig());
      ctx.appendSystemPrompt(
        'When you need clarification or a user choice, call the ask_user MCP tool with structured questions.'
      );
    },

    async onDispose(ctx) {
      await closeSessionServer(ctx.sessionId);
    }
  };
}
