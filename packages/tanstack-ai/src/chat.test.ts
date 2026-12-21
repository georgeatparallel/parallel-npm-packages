import { describe, expect, it } from 'vitest';
import { chat } from '@tanstack/ai';
import { fakeText } from '@tanstack/ai/testing';
import Parallel from 'parallel-web';
import { parallelFetchTool, parallelSearchTool } from './index.js';
import { fetchCall, mockFetch, searchResponse } from './test-utils.js';

describe('Parallel Search inside chat()', () => {
  it('executes a real native server tool and returns its sources to the model', async () => {
    const fetchMock = mockFetch(
      searchResponse([
        {
          url: 'https://example.com/evidence',
          title: 'Current evidence',
          excerpts: ['The cited answer.'],
        },
      ])
    );
    const search = parallelSearchTool({
      client: new Parallel({
        apiKey: 'test-key',
        fetch: fetchMock,
        maxRetries: 0,
      }),
      mode: 'fast',
    });
    const adapter = fakeText();
    adapter.setResponses([
      {
        toolCalls: [
          {
            name: 'parallel_search',
            input: { query: 'latest AI research' },
          },
        ],
      },
      ({ request }) => {
        const result = request.messages.find(
          (message) => message.role === 'tool'
        );
        expect(JSON.stringify(result)).toContain(
          'https://example.com/evidence'
        );
        return { text: 'The source confirms the answer.' };
      },
    ]);

    const result = await chat({
      adapter,
      threadId: 'thread_test',
      tools: [search],
      messages: [{ role: 'user', content: 'Find the latest research.' }],
      stream: false,
    });

    expect(result.text).toBe('The source confirms the answer.');
    expect(fetchCall(fetchMock).body).toEqual({
      search_queries: ['latest AI research'],
      mode: 'fast',
      advanced_settings: { max_results: 10 },
    });
    expect(adapter.state.callCount).toBe(2);
  });
});

it('reads a search result in the same session and reports per-page failures', async () => {
  const url = 'https://example.com/report';
  const missing = 'https://example.com/missing';
  const query = 'battery recycling report';
  const fetch = mockFetch({
    results: [{ url, excerpts: ['Recycling rose by 5%.'] }],
    errors: [
      {
        url: missing,
        error_type: 'not_found',
        http_status_code: 404,
        content: 'unrelated error page',
      },
    ],
  });
  fetch.mockResolvedValueOnce(
    Response.json(searchResponse([{ url, excerpts: ['See report'] }], 'task1'))
  );
  const options = {
    client: new Parallel({ apiKey: 'test-key', fetch, maxRetries: 0 }),
    sessionId: 'task1',
  };
  const adapter = fakeText();
  adapter.setResponses([
    { toolCalls: [{ name: 'parallel_search', input: { query } }] },
    ({ request }) => {
      expect(JSON.stringify(request.messages)).toContain(url);
      return {
        toolCalls: [
          {
            name: 'parallel_fetch',
            input: {
              urls: [url, missing],
              objective: 'Find the rate change.',
              search_queries: [query],
            },
          },
        ],
      };
    },
    ({ request }) => {
      const messages = JSON.stringify(request.messages);
      expect(messages).toContain('Recycling rose by 5%.');
      expect(messages).toContain('not_found');
      expect(messages).not.toContain('unrelated error page');
      return { text: '5%' };
    },
  ]);
  const result = await chat({
    adapter,
    threadId: 'test',
    messages: [{ role: 'user', content: 'How much did recycling change?' }],
    tools: [
      parallelSearchTool({ ...options, mode: 'fast' }),
      parallelFetchTool(options),
    ],
    stream: false,
  });
  expect(result.text).toBe('5%');
  expect(fetchCall(fetch).body.session_id).toBe('task1');
  const request = fetchCall(fetch, 1);
  expect(request.url).toBe('https://api.parallel.ai/v1/extract');
  expect(request.body).toEqual({
    urls: [url, missing],
    objective: 'Find the rate change.',
    search_queries: [query],
    session_id: 'task1',
  });
  expect(new Headers(request.init.headers).get('x-tool-calling-package')).toBe(
    'npm:@parallel-web/tanstack-ai/v0.1.0-rc.0'
  );
});
