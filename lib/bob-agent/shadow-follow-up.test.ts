import { getInvestigationDmThread } from '@/lib/slack/gengar-bolt';
import { isOwnerDmReply, resolveShadowFollowUp } from './shadow-follow-up';

jest.mock('@/lib/slack/gengar-bolt', () => ({ getInvestigationDmThread: jest.fn() }));

const event = { type: 'message', channel_type: 'im', channel: 'DTEST', ts: '200.000005',
  thread_ts: '200.000001', user: 'UBOB', text: '再看一下 appointment list' };
type DmMessage = Awaited<ReturnType<typeof getInvestigationDmThread>>[number];
type DmBlocks = NonNullable<DmMessage['blocks']>;
const draft = (ts: string, author: string, answer: string) => ({
  ts, user: author, text: 'Gengar 模拟回复',
  blocks: [{ type: 'section', text: { type: 'plain_text', text: answer } }] as DmBlocks,
});
const original = draft(event.thread_ts, 'UBOT', '模拟回复\nFirst draft');
original.blocks.unshift({ type: 'section', text: { type: 'mrkdwn',
  text: '<https://app.slack.com/archives/CSOURCE/p100000002?thread_ts=100.000001|查看原 thread>' } } as DmBlocks[number]);

test('only accepts ordinary owner messages already inside a one-on-one thread', () => {
  expect(isOwnerDmReply(event, 'UBOB')).toBe(true);
  expect(isOwnerDmReply({ ...event, user: 'UOTHER' }, 'UBOB')).toBe(false);
  expect(isOwnerDmReply({ ...event, thread_ts: undefined }, 'UBOB')).toBe(false);
  expect(isOwnerDmReply({ ...event, channel_type: 'channel' }, 'UBOB')).toBe(false);
  expect(isOwnerDmReply({ ...event, bot_id: 'BBOT' }, 'UBOB')).toBe(false);
});

test('uses the original case and the most recent preceding draft from Gengar', async () => {
  jest.mocked(getInvestigationDmThread).mockResolvedValue([
    original, draft('200.000002', 'UBOT', '追问回复\nUpdated draft'),
    draft('200.000003', 'UBOB', '追问回复\nCopied text'),
    draft('200.000006', 'UBOT', '追问回复\nLater draft'),
  ]);
  expect(await resolveShadowFollowUp(event, 'UBOT')).toEqual({ job: {
    id: 'EvShadowFollowDTESTM200000005', channel: 'CSOURCE', messageTs: '100.000002',
    threadTs: '100.000001', text: event.text, requester: 'UBOB', shadow: true,
    shadowFollowUp: { dmChannel: 'DTEST', dmThreadTs: event.thread_ts, previousDraft: 'Updated draft' },
  } });
  expect(getInvestigationDmThread).toHaveBeenCalledWith('UBOB', 'DTEST', event.thread_ts, event.ts);
});

test('leaves ordinary DMs alone and never uses a human-authored simulation lookalike', async () => {
  jest.mocked(getInvestigationDmThread).mockResolvedValue([{ ...original, user: 'UBOB' }]);
  expect(await resolveShadowFollowUp(event, 'UBOT')).toBeNull();
  jest.mocked(getInvestigationDmThread).mockResolvedValue([{ ...original, text: 'Regular DM' }]);
  expect(await resolveShadowFollowUp(event, 'UBOT')).toBeNull();
});

test('a genuine draft whose source is missing is handled silently', async () => {
  jest.mocked(getInvestigationDmThread).mockResolvedValue([{ ...original, blocks: original.blocks.slice(1) }]);
  expect(await resolveShadowFollowUp(event, 'UBOT')).toEqual({ job: null });
});
