import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '@/pages/api/gengar/event';
import emojiChanged from '@/lib/events-handlers/emoji-changed';
import { enqueueMention, releaseMention } from '@/lib/bob-agent/queue';
import { acknowledgeMention, canShareShadowDraft, publishView, slackGroupIncludesUser } from '@/lib/slack/gengar-bolt';
import { monitorUserMessages } from '@/lib/events-handlers/message-monitor';
import { redis } from '@/lib/upstash/upstash';

jest.mock('@/lib/slack/slack', () => ({ verifyRequest: jest.fn(() => ({ status: true })) }));
jest.mock('@/lib/events-handlers/emoji-changed', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/events-handlers/user-status-changed', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/events-handlers/channel-created', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/events-handlers/channel-archive', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/events-handlers/chat', () => ({ response_container: jest.fn(), send_response: jest.fn(), set_suggested_prompts: jest.fn() }));
jest.mock('@/lib/events-handlers/team-join', () => ({ teamJoin: jest.fn() }));
jest.mock('@/lib/events-handlers/user-change', () => ({ userChange: jest.fn() }));
jest.mock('@/lib/events-handlers/message-monitor', () => ({ monitorUserMessages: jest.fn() }));
jest.mock('@/lib/utils/logger', () => ({ logger: { scope: () => ({ info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() }) } }));
jest.mock('@/lib/bob-agent/queue', () => ({ enqueueMention: jest.fn(), releaseMention: jest.fn(async () => {}) }));
jest.mock('@/lib/slack/gengar-bolt', () => ({
  acknowledgeMention: jest.fn(), canShareShadowDraft: jest.fn(), publishView: jest.fn(), slackGroupIncludesUser: jest.fn(async () => false),
}));
jest.mock('@/lib/upstash/upstash', () => ({ redis: { eval: jest.fn(), get: jest.fn() } }));

const SECRET = 'test-pet-match-signing-secret';
const originalFetch = global.fetch;
const originalSecret = process.env.SLACK_SIGNING_SECRET;
const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const linkEvent = (url = 'https://star.baobo.me/?v=relay-test') => ({
  type: 'event_callback',
  event: { type: 'link_shared', channel: 'C_TEST', message_ts: '123.456', links: [{ url }] },
});

describe('private mention mode', () => {
  const shadow = {
    BOB_AGENT_SHADOW: '1', BOB_AGENT_TEAM_ID: 'TTEST', BOB_AGENT_CHANNEL_ID: 'CTEST',
    BOB_AGENT_USER_ID: 'UBOB', BOB_AGENT_BOT_USER_ID: 'UGENGAR', BOB_AGENT_WORKER_TOKEN: 'x'.repeat(32),
  };
  const original = { ...process.env };
  const message = { type: 'message', channel_type: 'channel', channel: 'CANOTHER',
    user: 'UCOLLEAGUE', ts: '123.456', thread_ts: '110.999', text: '<@UBOB> 请排查预约' };
  const payload = { type: 'event_callback', team_id: 'TTEST', event_id: 'EvShadow', event: message };
  beforeEach(() => Object.assign(process.env, shadow));
  afterEach(() => {
    for (const key of Object.keys(shadow)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  test.each([
    message,
    { ...message, type: 'app_mention', text: '<@UGENGAR> FYI' },
  ])('silently queues direct mentions from a colleague in accessible channels', async event => {
    jest.mocked(canShareShadowDraft).mockResolvedValue(true);
    jest.mocked(enqueueMention).mockResolvedValue(true);
    expect((await send({ ...payload, event })).response.statusCode).toBe(200);
    expect(canShareShadowDraft).toHaveBeenCalledWith('CANOTHER', 'UBOB');
    expect(enqueueMention).toHaveBeenCalledWith(expect.objectContaining({
      id: 'EvCANOTHERM123456', channel: 'CANOTHER', requester: 'UCOLLEAGUE', threadTs: '110.999', shadow: true,
    }));
    expect(acknowledgeMention).not.toHaveBeenCalled();
  });

  test.each(['group', 'channel'])('queues a signed owner subscription without bot membership (%s)', async channel_type => {
    const owner = { user_id: 'UBOB', team_id: 'TTEST', is_bot: false };
    const body = { ...payload, event: { ...message, channel_type }, is_ext_shared_channel: false, authorizations: [owner] };
    jest.mocked(canShareShadowDraft).mockResolvedValue(false);
    jest.mocked(enqueueMention).mockResolvedValue(true);
    await send(body);
    expect(canShareShadowDraft).not.toHaveBeenCalled();
    expect(enqueueMention).toHaveBeenCalledWith(expect.objectContaining({ shadowReader: 'UBOB', shadow: true }));
    for (const patch of [{ is_ext_shared_channel: true }, { authorizations: [{ ...owner, user_id: 'UOTHER' }] },
      { authorizations: [{ ...owner, is_bot: true }] }, { event: { ...message, text: '<@UGENGAR> hello' } },
      { event: { ...message, text: 'unrelated' } }]) await send({ ...body, ...patch });
    expect(enqueueMention).toHaveBeenCalledTimes(1);
    expect(acknowledgeMention).not.toHaveBeenCalled();
    expect(monitorUserMessages).not.toHaveBeenCalled();
  });

  test('never forwards user subscriptions if shadow mode is disabled', async () => {
    process.env.BOB_AGENT_SHADOW = '0';
    await send({ ...payload, authorizations: [{ user_id: 'UBOB', team_id: 'TTEST', is_bot: false }],
      event: { ...message, channel: 'CTEST', channel_type: 'group' } });
    expect(enqueueMention).not.toHaveBeenCalled();
    expect(monitorUserMessages).not.toHaveBeenCalled();
    expect(acknowledgeMention).not.toHaveBeenCalled();
  });

  test('only signed owner commands reach the separate BD queue', async () => {
    const oldKey = process.env.GENGAR_BD_KEY;
    process.env.GENGAR_BD_KEY = 'x'.repeat(48);
    try {
      const body = { ...payload, event: { ...message, ts:'1798396250.489599', thread_ts:'1798396200.123456',
        user:'UBOB', text:'<@UGENGAR> 帮我处理一下' } };
      expect((await send(body, {'x-slack-signature':'bad'})).response.statusCode).toBe(403);
      expect(redis.eval).not.toHaveBeenCalled();
      expect((await send(body)).response.statusCode).toBe(200);
      expect(redis.eval).toHaveBeenCalledWith(expect.any(String),
        ['gengar:bd:v1:CANOTHER-1798396250.489599','gengar:bd:v1:due'],expect.any(Array));
      expect(enqueueMention).not.toHaveBeenCalled();
    } finally {
      if (oldKey === undefined) delete process.env.GENGAR_BD_KEY;
      else process.env.GENGAR_BD_KEY = oldKey;
    }
  });

  test('skips self-mentions, bots without an owner mention, plain text, group tags and inaccessible or externally shared channels', async () => {
    jest.mocked(canShareShadowDraft).mockResolvedValue(false);
    for (const change of [{ user: 'UBOB' }, { bot_id: 'BTEST', text: '<@UGENGAR> 排查' }, { text: '@Bob 排查' },
      { text: '<!subteam^SGROUP> 排查' }, { text: '> <@UBOB> 排查' }]) {
      expect((await send({ ...payload, event: { ...message, ...change } })).response.statusCode).toBe(200);
    }
    await send({ ...payload, is_ext_shared_channel: true });
    await send(payload);
    expect(canShareShadowDraft).toHaveBeenCalledTimes(1);
    expect(enqueueMention).not.toHaveBeenCalled();
    expect(acknowledgeMention).not.toHaveBeenCalled();
  });
});

async function send(payload: object, extraHeaders: Record<string, string> = {}) {
  // Whitespace and escaped characters must survive the relay for Slack's signature.
  const rawBody = JSON.stringify(payload, null, 2) + '\n';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac('sha256', SECRET).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const req = Object.assign(Readable.from([Buffer.from(rawBody)]), {
    body: payload,
    method: 'POST',
    url: '/api/gengar/event',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature, ...extraHeaders },
  }) as unknown as NextApiRequest;
  const response = {
    statusCode: 200,
    headersSent: false,
    status: jest.fn(function (this: { statusCode: number }, status: number) { this.statusCode = status; return this; }),
    end: jest.fn(function (this: { headersSent: boolean }) { this.headersSent = true; return this; }),
    json: jest.fn(function (this: { headersSent: boolean }) { this.headersSent = true; return this; }),
  };
  await handler(req, response as unknown as NextApiResponse);
  return { response, req, rawBody };
}

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock;
  process.env.SLACK_SIGNING_SECRET = SECRET;
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
});

afterAll(() => {
  global.fetch = originalFetch;
  if (originalSecret === undefined) delete process.env.SLACK_SIGNING_SECRET;
  else process.env.SLACK_SIGNING_SECRET = originalSecret;
});

test('relays a signed game link to the fixed game endpoint with the original bytes and signature', async () => {
  const { response, req, rawBody } = await send(linkEvent());
  expect(response.statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith('https://star.baobo.me/api/slack/events', expect.objectContaining({
    method: 'POST',
    redirect: 'error',
    body: rawBody,
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': req.headers['x-slack-request-timestamp'], 'x-slack-signature': req.headers['x-slack-signature'] },
    signal: expect.any(AbortSignal),
  }));
});

test.each([
  ['invalid signature', { 'x-slack-signature': 'v0=invalid' }],
  ['old timestamp', { 'x-slack-request-timestamp': '1' }],
  ['invalid timestamp', { 'x-slack-request-timestamp': 'nope' }],
])('rejects %s without relaying', async (_label, headers) => {
  const { response } = await send(linkEvent(), headers);
  expect(response.statusCode).toBe(403);
  expect(fetchMock).not.toHaveBeenCalled();
});

test('does not relay when the signing secret is absent', async () => {
  delete process.env.SLACK_SIGNING_SECRET;
  const { response } = await send(linkEvent());
  expect(response.statusCode).toBe(403);
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each(['https://example.com/', 'https://star.baobo.me.evil.example/', 'http://star.baobo.me/'])('does not relay other links: %s', async (url) => {
  const { response } = await send(linkEvent(url));
  expect(response.statusCode).toBe(200);
  expect(fetchMock).not.toHaveBeenCalled();
});

test('does not mark a Slack retry as already processed by the game', async () => {
  const { response } = await send(linkEvent(), { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_error' });
  expect(response.statusCode).toBe(200);
  expect(fetchMock.mock.calls[0][1]?.headers).not.toHaveProperty('x-slack-retry-num');
});

test('returns a failure so Slack can retry when the game rejects the event', async () => {
  fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
  const { response } = await send(linkEvent());
  expect(response.statusCode).toBe(502);
});

test('returns a failure so Slack can retry on a network error', async () => {
  fetchMock.mockRejectedValue(new Error('offline'));
  const { response } = await send(linkEvent());
  expect(response.statusCode).toBe(500);
});

test('keeps the original handler for other events', async () => {
  const payload = { type: 'event_callback', event: { type: 'emoji_changed', subtype: 'add', name: 'test' } };
  const { response, req } = await send(payload);
  expect(response.statusCode).toBe(200);
  expect(emojiChanged).toHaveBeenCalledWith(req);
  expect(req.body).toEqual(payload);
  expect(fetchMock).not.toHaveBeenCalled();
});

test('keeps URL verification on the original callback', async () => {
  const { response } = await send({ type: 'url_verification', challenge: 'relay-check' });
  expect(response.json).toHaveBeenCalledWith({ challenge: 'relay-check' });
  expect(fetchMock).not.toHaveBeenCalled();
});

describe('Bob private-channel pilot', () => {
  const values = {
    BOB_AGENT_TEAM_ID: 'TTEST', BOB_AGENT_CHANNEL_ID: 'CTEST',
    BOB_AGENT_USER_ID: 'UBOB', BOB_AGENT_WORKER_TOKEN: 'x'.repeat(32),
    BOB_AGENT_BOT_USER_ID: 'UGENGAR', BOB_AGENT_USERGROUP_IDS: 'SGROOMING',
  };
  const original = { ...process.env };
  const event = { type: 'event_callback', team_id: 'TTEST', event_id: 'Ev123', event: {
    type: 'message', channel_type: 'group', channel: 'CTEST', user: 'UOTHER',
    text: '<@UBOB> 请调查预约保存失败的原因', ts: '123.456', thread_ts: '110.999',
  } };

  beforeEach(() => {
    Object.assign(process.env, values);
    jest.mocked(enqueueMention).mockResolvedValue(true);
  });
  afterEach(() => {
    for (const key of Object.keys(values)) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  test('shows Bob the private Home with only the refresh action and no MCP settings', async () => {
    jest.mocked(redis.eval).mockResolvedValueOnce([]);
    const home = { ...event, event: { type: 'app_home_opened', user: 'UBOB', tab: 'home' } };
    expect((await send(home)).response.statusCode).toBe(200);
    expect(publishView).toHaveBeenCalledWith('UBOB', {
      type: 'home', blocks: [
        { type: 'header', text: { type: 'plain_text', text: 'Bob 的待办' } },
        { type: 'section', text: { type: 'mrkdwn', text: '现在没有待跟进的事项。' },
          accessory: { type: 'button', text: { type: 'plain_text', text: '刷新' }, action_id: 'bob_agent_home_refresh' } },
      ],
    });
  });

  test.each([['TTEST', 'UOTHER'], ['TOTHER', 'UBOB']])('shows only the access hint in %s for %s', async (team, user) => {
    const home = { ...event, team_id: team, event: { type: 'app_home_opened', user, tab: 'home' } };
    expect((await send(home)).response.statusCode).toBe(200);
    expect(redis.eval).not.toHaveBeenCalled();
    expect(publishView).toHaveBeenCalledWith(user, {
      type: 'home', blocks: [{ type: 'section', text: { type: 'plain_text', text: '这个页面只对 Bob 开放。' } }],
    });
  });

  test('checks the Slack signature and ignores the Messages tab', async () => {
    const home = { ...event, event: { type: 'app_home_opened', user: 'UBOB', tab: 'home' } };
    expect((await send(home, { 'x-slack-signature': 'v0=' + 'a'.repeat(64) })).response.statusCode).toBe(403);
    expect((await send({ ...home, event: { ...home.event, tab: 'messages' } })).response.statusCode).toBe(200);
    expect(publishView).not.toHaveBeenCalled();
  });

  test('records a signed mention before acknowledging it', async () => {
    expect((await send(event)).response.statusCode).toBe(200);
    expect(enqueueMention).toHaveBeenCalledWith({ id: 'EvCTESTM123456', channel: 'CTEST', requester: 'UOTHER',
      threadTs: '110.999', messageTs: '123.456', text: event.event.text, intent: 'investigation' });
    expect(monitorUserMessages).not.toHaveBeenCalled();
    expect(acknowledgeMention).toHaveBeenCalledWith('CTEST', '123.456');
    expect(releaseMention).toHaveBeenCalledWith('EvCTESTM123456');
  });

  test('continues a signed pilot thread reply received directly from Slack', async () => {
    const previous = process.env.BOB_AGENT_PILOT_EXTRAS;
    process.env.BOB_AGENT_PILOT_EXTRAS = '1';
    try {
      jest.mocked(redis.get).mockResolvedValueOnce({
        job: { id: 'EvOriginal', channel: 'CTEST', threadTs: '110.999', messageTs: '110.999',
          requester: 'UOTHER', text: '请排查 booking request' },
        replyTs: '120.001', answer: '发我 booking request ID。', waitFor: 'booking_request_id',
      });
      expect((await send({ ...event, event: { ...event.event, text: '1234567' } })).response.statusCode).toBe(200);
      expect(enqueueMention).toHaveBeenCalledWith(expect.objectContaining({
        id: 'EvFollowCTESTM120001', requester: 'UOTHER', text: expect.stringContaining('1234567'),
      }));
      expect(acknowledgeMention).toHaveBeenCalledWith('CTEST', '123.456');
    } finally {
      if (previous === undefined) delete process.env.BOB_AGENT_PILOT_EXTRAS;
      else process.env.BOB_AGENT_PILOT_EXTRAS = previous;
    }
  });

  test('deduplicates a Gengar mention delivered in both Slack event forms', async () => {
    jest.mocked(enqueueMention).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const text = '<@UBOB> <@UGENGAR> 帮忙 A 一下 <https://github.com/MoeGolibrary/example/pull/12|PR>';
    await send({ ...event, event: { ...event.event, text } });
    await send({ ...event, event_id: 'EvOther', event: { ...event.event, type: 'app_mention', channel_type: undefined, text } });
    expect(enqueueMention).toHaveBeenCalledTimes(2);
    expect(enqueueMention).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: 'EvCTESTM123456', intent: 'pr_review' }));
    expect(enqueueMention).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: 'EvCTESTM123456', intent: 'pr_review' }));
    expect(acknowledgeMention).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['<@UGENGAR> 查下 CS-1234', 'cs_ticket'],
    ['<!subteam^SGROOMING|@grooming-eng> 本地测试：帮忙查 CS-1234', 'cs_ticket'],
    ['<@UBOB> <https://github.com/MoeGolibrary/example/pull/12|PR>', 'pr_review'],
  ])('routes an actionable mention: %s', async (text, intent) => {
    await send({ ...event, event: { ...event.event, text } });
    expect(enqueueMention).toHaveBeenCalledWith(expect.objectContaining({ intent }));
  });

  test('looks up the membership of a previously unknown group for an actionable message', async () => {
    jest.mocked(slackGroupIncludesUser).mockResolvedValueOnce(true);
    await send({ ...event, event: { ...event.event, text: '<!subteam^SNEW> 查下 CS-1234' } });
    expect(slackGroupIncludesUser).toHaveBeenCalledWith('SNEW', 'UBOB');
    expect(enqueueMention).toHaveBeenCalledWith(expect.objectContaining({ intent: 'cs_ticket' }));
  });

  test('does not react again for a repeated Slack event', async () => {
    jest.mocked(enqueueMention).mockResolvedValueOnce(false);
    expect((await send(event)).response.statusCode).toBe(200);
    expect(acknowledgeMention).not.toHaveBeenCalled();
  });

  test('rejects a forged callback before enqueue', async () => {
    expect((await send(event, { 'x-slack-signature': 'v0=' + 'a'.repeat(64) })).response.statusCode).toBe(403);
    expect(enqueueMention).not.toHaveBeenCalled();
  });

  test('lets Bob explicitly invoke the pilot by mentioning himself in the test channel', async () => {
    expect((await send({ ...event, event: { ...event.event, user: 'UBOB' } })).response.statusCode).toBe(200);
    expect(enqueueMention).toHaveBeenCalledTimes(1);
  });

  test.each([
    { channel: 'COTHER' }, { bot_id: 'BOTHER' }, { subtype: 'message_changed' },
    { text: '&gt; <@UBOB> 请调查问题' }, { text: 'fyi <@UBOB>' }, { text: '<@UBOB>' },
    { text: '<@UBOB> FYI <https://github.com/MoeGolibrary/example/pull/12|PR>' },
    { text: '<@UGENGAR> 收到，谢谢' }, { text: '<!subteam^SOTHER> 查一下 CS-1234' },
  ])('skips ineligible messages (%j)', async (patch) => {
    await send({ ...event, event: { ...event.event, ...patch } });
    expect(enqueueMention).not.toHaveBeenCalled();
  });

  test('leaves a failed enqueue eligible for Slack retry', async () => {
    jest.mocked(enqueueMention).mockRejectedValueOnce(new Error('Redis unavailable'));
    expect((await send(event)).response.statusCode).toBe(500);
    expect((await send(event)).response.statusCode).toBe(200);
  });
});
