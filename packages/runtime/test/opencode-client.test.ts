import { describe, expect, it, vi } from 'vitest';

import {
  isExactSessionNotFound,
  OpenCodeApiError,
  OpenCodeHttpClient,
  type FetchLike
} from '../src/adapters/opencode/client.js';

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('OpenCodeHttpClient', () => {
  it('uses basic auth, explicit paths and the documented request bodies', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const fakeFetch: FetchLike = async (input, init = {}) => {
      requests.push({ url: String(input), init });
      const url = String(input);
      if (url.endsWith('/api/session')) {
        return jsonResponse({
          data: {
            id: 'ses_probe_1',
            projectID: 'project_1',
            location: { directory: '/tmp/alpha' },
            time: { created: 1, updated: 1 }
          }
        });
      }
      if (url.endsWith('/api/session/ses_probe_1/move')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({});
    };

    const client = new OpenCodeHttpClient({
      baseUrl: 'http://127.0.0.1:4664',
      password: 'test-password',
      fetchImpl: fakeFetch
    });

    const session = await client.createSession({
      title: 'w02 probe',
      directory: '/tmp/alpha',
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'max' }
    });
    expect(session.id).toBe('ses_probe_1');
    await client.moveSession(session.id, '/tmp/beta');

    const headers = requests[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${Buffer.from('opencode:test-password', 'utf8').toString('base64')}`
    );
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      title: 'w02 probe',
      location: { directory: '/tmp/alpha' },
      model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'max' }
    });
    expect(JSON.parse(String(requests[1]?.init.body))).toEqual({ directory: '/tmp/beta' });
  });

  it('sends the location as the deepObject query parameter', async () => {
    let requestedUrl = '';
    const client = new OpenCodeHttpClient({
      baseUrl: 'http://127.0.0.1:4664',
      password: 'test-password',
      fetchImpl: async (input) => {
        requestedUrl = String(input);
        return jsonResponse({ location: { directory: '/tmp/alpha' }, data: [] });
      }
    });

    await client.listSkills('/tmp/alpha');
    const url = new URL(requestedUrl);
    expect(url.pathname).toBe('/api/skill');
    expect(url.searchParams.get('location[directory]')).toBe('/tmp/alpha');
  });

  it('surfaces the native error tag without leaking auth headers', async () => {
    const client = new OpenCodeHttpClient({
      baseUrl: 'http://127.0.0.1:4664',
      password: 'secret-value',
      fetchImpl: async () =>
        jsonResponse({ _tag: 'UnauthorizedError', message: 'Authentication required' }, 401)
    });

    await expect(client.info()).rejects.toMatchObject({
      name: 'OpenCodeApiError',
      status: 401,
      tag: 'UnauthorizedError'
    } satisfies Partial<OpenCodeApiError>);
  });

  it('recognizes only the archived exact SessionNotFoundError shape', async () => {
    const sessionId = 'ses_exact_missing';
    const makeClient = (response: Response) =>
      new OpenCodeHttpClient({
        baseUrl: 'http://127.0.0.1:4664',
        password: 'test-password',
        fetchImpl: async () => response
      });

    const exact = await makeClient(
      jsonResponse(
        { _tag: 'SessionNotFoundError', sessionID: sessionId, message: 'Session not found' },
        404
      )
    )
      .getSession(sessionId)
      .catch((error: unknown) => error);
    expect(exact).toMatchObject({
      status: 404,
      tag: 'SessionNotFoundError',
      sessionId,
      messageIsString: true
    });
    expect(isExactSessionNotFound(exact, sessionId)).toBe(true);

    const cases: Array<[string, Response]> = [
      ['generic 404', jsonResponse({ message: 'not found' }, 404)],
      [
        'wrong session id',
        jsonResponse(
          { _tag: 'SessionNotFoundError', sessionID: 'ses_other', message: 'Session not found' },
          404
        )
      ],
      [
        'non-string message',
        jsonResponse(
          { _tag: 'SessionNotFoundError', sessionID: sessionId, message: 42 },
          404
        )
      ],
      [
        'HTML 404',
        new Response('<html>not found</html>', {
          status: 404,
          headers: { 'content-type': 'text/html' }
        })
      ]
    ];
    for (const [name, response] of cases) {
      const error = await makeClient(response)
        .getSession(sessionId)
        .catch((value: unknown) => value);
      expect(error, name).toBeInstanceOf(OpenCodeApiError);
      expect(isExactSessionNotFound(error, sessionId), name).toBe(false);
    }
    expect(isExactSessionNotFound(exact, 'ses_other')).toBe(false);
  });

  it('forces redirect:error on guarded fetches', async () => {
    let redirectOption: RequestRedirect | undefined;
    const client = new OpenCodeHttpClient({
      baseUrl: 'http://127.0.0.1:4664',
      password: 'test-password',
      fetchImpl: async (_input, init) => {
        redirectOption = init?.redirect;
        return jsonResponse({ version: '2.2.7', pid: 1 });
      }
    });

    await client.info();
    expect(redirectOption).toBe('error');
  });

  it('parses a finite SSE stream without treating comments as events', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(
          encoder.encode(
            'data: {"id":"evt_1","type":"server.connected","data":{}}\n\n: heartbeat\n\n'
          )
        );
        controller.enqueue(
          encoder.encode(
            'data: {"id":"evt_2","type":"session.moved","data":{"sessionID":"ses_probe_1"}}\n\n'
          )
        );
        controller.close();
      }
    });
    const client = new OpenCodeHttpClient({
      baseUrl: 'http://127.0.0.1:4664',
      password: 'test-password',
      fetchImpl: async () => new Response(stream, { status: 200 })
    });

    const events = [];
    for await (const event of client.subscribeEvents({ types: ['session.moved'] })) {
      events.push(event);
    }
    expect(events.map((event) => event.type)).toEqual(['server.connected', 'session.moved']);
  });
});
