import { getCache, setCacheEx } from '../upstash/upstash';
import { checkAntigravityResets } from './antigravity-reset.service';

const mockPostMessage = jest.fn();

jest.mock('../upstash/upstash', () => ({ getCache: jest.fn(), setCacheEx: jest.fn() }));
jest.mock('@slack/web-api', () => ({
  WebClient: jest.fn(() => ({ chat: { postMessage: mockPostMessage } })),
}));

it('posts only a recent all-user reset and keeps the existing Slack deduplication key', async () => {
  const channel = 'C_TEST';
  const now = Date.parse('2026-12-06T01:00:00Z');
  const reset = (id: string, overrides = {}) => ({
    id,
    product: 'antigravity',
    kind: 'reset',
    scope: 'all',
    announced_at: '2026-12-05T22:05:13Z',
    text: 'Resetting Gemini quota for everyone!',
    source: { type: 'x_post', url: `https://x.com/_mohansolo/status/${id}` },
    ...overrides,
  });
  const sentKeys = new Set(['antigravity:reset:sent:C_TEST:antigravity-1']);
  jest.mocked(getCache).mockImplementation(async (key) => sentKeys.has(key) ? '1' : '');
  jest.mocked(setCacheEx).mockImplementation(async (key) => {
    sentKeys.add(key);
    return 'OK';
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
    meta: { api_version: 'v1' },
    data: [
      reset('1'),
      reset('2'),
      reset('3', { scope: 'paid' }),
      reset('4', { kind: 'policy' }),
      reset('5', { announced_at: '2026-12-04T22:05:13Z' }),
    ],
  }));

  try {
    await checkAntigravityResets(channel, now);
    await checkAntigravityResets(channel, now);

    expect(fetch).toHaveBeenCalledWith('https://resetgemini.com/data/resets.json', expect.anything());
    expect(mockPostMessage).toHaveBeenCalledTimes(1);
    expect(mockPostMessage).toHaveBeenCalledWith(expect.objectContaining({
      channel,
      username: 'Varun Mohan',
      text: 'Resetting Gemini quota for everyone!',
      blocks: expect.arrayContaining([expect.objectContaining({
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '2026-12-05 14:05:13 PST  ·  <https://x.com/_mohansolo/status/2|View on X>' }],
      })]),
    }));
    expect(sentKeys).toContain('antigravity:reset:sent:C_TEST:antigravity-2');
  } finally {
    fetch.mockRestore();
  }
});
