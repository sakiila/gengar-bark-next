import { redis } from '@/lib/upstash/upstash';
import { getThreadReplies } from '@/lib/slack/gengar-bolt';
import { enqueueMention, releaseMention } from './queue';
import { matchesFollowUp, queueFollowUp, queueRecheck } from './thread-work';
import { findHistoricalCs } from './case-search';

jest.mock('@/lib/upstash/upstash', () => ({ redis: { get: jest.fn(), eval: jest.fn() } }));
jest.mock('@/lib/slack/gengar-bolt', () => ({ acknowledgeMention: jest.fn(), getThreadReplies: jest.fn() }));
jest.mock('./queue', () => ({ enqueueMention: jest.fn(), releaseMention: jest.fn() }));

const job = { id: 'EvTest', channel: 'CTEST', threadTs: '123.001', messageTs: '123.001',
  requester: 'UASKER', text: '查一下这个 booking request', intent: 'investigation' as const };
const waiting = { job, replyTs: '124.002', answer: '发我下 booking request ID。', waitFor: 'booking_request_id' };
const follow = { type: 'message', channel_type: 'group', user: 'UASKER', text: '6872003', ts: '125.001', thread_ts: '123.001' };

beforeEach(() => jest.clearAllMocks());

test('continues a matching answer from the requester and deduplicates on the pending question', async () => {
  jest.mocked(redis.get).mockResolvedValue(waiting);
  jest.mocked(enqueueMention).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const queued = await queueFollowUp('CTEST', follow);
  expect(queued).toMatchObject({ id: 'EvFollowCTESTM124002', messageTs: '125.001', requester: 'UASKER' });
  expect(queued?.text).toContain('6872003');
  expect(await queueFollowUp('CTEST', { ...follow, ts: '126.001' })).toBeNull();
  expect(enqueueMention).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: queued?.id }));
});

test('does not pick up chatter, other senders, or replies from before the question', async () => {
  jest.mocked(redis.get).mockResolvedValue(waiting);
  for (const patch of [{ text: '嗯嗯收到' }, { user: 'UOTHER' }, { ts: '122.002' }]) {
    expect(await queueFollowUp('CTEST', { ...follow, ...patch })).toBeNull();
  }
  expect(matchesFollowUp('booking_request_id', 'order ID: 6872003')).toBe(false);
  expect(enqueueMention).not.toHaveBeenCalled();
});

test('rechecks only for the requester and deduplicates against the latest human message', async () => {
  jest.mocked(redis.get).mockResolvedValue(waiting);
  jest.mocked(getThreadReplies).mockResolvedValue([{ user: 'UASKER', ts: '126.001' }, { bot_id: 'B1', ts: '127.001' }]);
  jest.mocked(enqueueMention).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await queueRecheck('CTEST', '124.002', 'UOTHER', job.threadTs)).toBe('forbidden');
  expect(await queueRecheck('CTEST', '124.002', 'UASKER', '120.000')).toBe('expired');
  expect(await queueRecheck('CTEST', '124.002', 'UASKER', job.threadTs)).toBe('queued');
  expect(await queueRecheck('CTEST', '124.002', 'UASKER', job.threadTs)).toBe('duplicate');
  expect(enqueueMention).toHaveBeenCalledWith(expect.objectContaining({
    id: 'EvRecheckCTESTM124002T126001', recheck: { replyTs: '124.002', previousAnswer: waiting.answer },
  }));
  expect(releaseMention).toHaveBeenCalledTimes(1);
});

test('searches only for the exact CS ticket in the configured public support channel', async () => {
  const old = process.env;
  process.env = { ...old, BOB_AGENT_PILOT_EXTRAS: '1', BOB_AGENT_CS_SEARCH_CHANNEL: 'CSUPPORT' };
  jest.mocked(redis.eval).mockResolvedValue({ token: 'mock-action-token' });
  const search = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({
    ok: true, results: { messages: [
      { channel_id: 'CSUPPORT', content: 'CS-1234 condition', permalink: 'https://moego.slack.com/archives/CSUPPORT/p1234' },
      { channel_id: 'COTHER', content: 'CS-1234 unrelated', permalink: 'https://moego.slack.com/archives/COTHER/p1234' },
    ] },
  })));
  try {
    const results = await findHistoricalCs({ ...job, intent: 'cs_ticket', text: '看下 CS-1234' });
    expect(results).toHaveLength(1);
    expect(search).toHaveBeenCalledWith('https://slack.com/api/assistant.search.context', expect.objectContaining({
      body: expect.stringContaining('in:<#CSUPPORT>'),
    }));
  } finally {
    search.mockRestore();
    process.env = old;
  }
});
