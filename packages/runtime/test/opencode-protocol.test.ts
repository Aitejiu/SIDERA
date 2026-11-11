import { describe, expect, it } from 'vitest';

import {
  OpenCodeProtocolError,
  SseDecoder,
  parseAgentList,
  parseConfigEntries,
  parseEventFrame,
  parseMcpList,
  parseMessagesEnvelope,
  parseModelList,
  parseSessionEnvelope,
  parseSseText,
  parseSkillList
} from '../src/adapters/opencode/protocol.js';

const sessionFixture = {
  data: {
    id: 'ses_probe_1',
    projectID: 'project_1',
    title: 'w02 probe',
    agent: 'probe-alpha',
    model: { providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variant: 'max' },
    location: { directory: '/tmp/workbench/w02-alpha' },
    subpath: 'w02-alpha',
    time: { created: 1, updated: 2 }
  }
};

describe('OpenCode session parsing', () => {
  it('keeps native ids opaque and validates the required location/time fields', () => {
    const session = parseSessionEnvelope(sessionFixture);
    expect(session.id).toBe('ses_probe_1');
    expect(session.location.directory).toBe('/tmp/workbench/w02-alpha');
    expect(session.model).toEqual({
      providerID: 'opencode-go',
      id: 'deepseek-v4.1-flash',
      variant: 'max'
    });
  });

  it('rejects a response without a location', () => {
    expect(() =>
      parseSessionEnvelope({ data: { ...sessionFixture.data, location: undefined } })
    ).toThrow(OpenCodeProtocolError);
  });

  it('parses messages without inventing content', () => {
    const messages = parseMessagesEnvelope({
      data: [
        { id: 'msg_1', type: 'synthetic', text: 'marker' },
        { id: 'msg_2', type: 'assistant', content: [{ type: 'text', text: 'ok' }] }
      ],
      cursor: {}
    });
    expect(messages.map((message) => message.id)).toEqual(['msg_1', 'msg_2']);
  });
});

describe('OpenCode catalog parsing', () => {
  it('extracts model variants for the explicit Go route', () => {
    const models = parseModelList({
      data: [
        {
          providerID: 'opencode-go',
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash 1017',
          status: 'active',
          enabled: true,
          variants: [
            { id: 'low', settings: { reasoningEffort: 'low' } },
            { id: 'max', settings: { reasoningEffort: 'max' } }
          ]
        }
      ]
    });
    expect(models[0]?.variants.map((variant) => variant.id)).toEqual(['low', 'max']);
    expect(() =>
      parseModelList({
        data: [{ providerID: 'opencode-go', id: 'deepseek-v4.1-flash', variants: [] }]
      })
    ).toThrow(/model.status/);
  });

  it('parses agents, skills, MCP and config sources', () => {
    expect(
      parseAgentList({
        location: { directory: '/tmp/a' },
        data: [{ id: 'probe-alpha', name: 'Probe Alpha', mode: 'primary' }]
      })[0]?.id
    ).toBe('probe-alpha');

    expect(
      parseSkillList({
        location: { directory: '/tmp/a' },
        data: [{ id: 'probe-shared-skill', name: 'probe-shared-skill', path: '/tmp/skills/probe/SKILL.md' }]
      })[0]?.name
    ).toBe('probe-shared-skill');

    expect(
      parseMcpList({
        location: { directory: '/tmp/a' },
        data: [{ name: 'probe-mcp', status: { status: 'disabled' } }]
      })[0]?.status
    ).toEqual({ status: 'disabled' });

    expect(
      parseConfigEntries([
        { type: 'document', path: '/tmp/opencode.json', info: { agents: {} } },
        { type: 'directory', path: '/tmp/skills' }
      ]).map((entry) => entry.type)
    ).toEqual(['document', 'directory']);
  });
});

describe('OpenCode SSE parsing', () => {
  it('decodes split frames, comments and JSON payloads', () => {
    const decoder = new SseDecoder();
    const first = decoder.push('data: {"id":"evt_1","type":"server.');
    const second = decoder.push(
      'connected","data":{}}\n\n: heartbeat\n\ndata: {"id":"evt_2","type":"session.moved","data":{"sessionID":"ses_1"}}\n\n'
    );

    expect(first).toEqual([]);
    expect(second).toHaveLength(2);
    expect(second.map((frame) => parseEventFrame(frame).id)).toEqual(['evt_1', 'evt_2']);
    expect(parseEventFrame(second[1]!)).toMatchObject({
      type: 'session.moved',
      data: { sessionID: 'ses_1' }
    });
  });

  it('ignores comment-only blocks', () => {
    expect(parseSseText(': heartbeat\n\n')).toEqual([]);
  });
});
