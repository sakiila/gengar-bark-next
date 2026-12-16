import { getInvestigationDmThread } from '@/lib/slack/gengar-bolt';
import { getRepairJob, isOwnerDm, isOwnerDmReply, resolveShadowFollowUp } from './shadow-follow-up';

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

test('requires a literal repair command from the owner in a direct message', () => {
  const repo = 'owner/test';
  const direct = { ...event, thread_ts: undefined, text: '帮我开个 PR owner/test：修 README' };
  if (!isOwnerDm(direct, 'UBOB')) throw new Error('Expected an owner DM');
  expect(getRepairJob(direct, repo)).toMatchObject({
    requester: 'UBOB', channel: 'DTEST', threadTs: direct.ts, text: 'owner/test：修 README', shadow: true, repair: { repo },
  });
  expect(isOwnerDm(direct, 'USOMEONEELSE')).toBe(false);
  expect(isOwnerDm({ ...direct, channel_type: 'group' }, 'UBOB')).toBe(false);
  expect(isOwnerDm({ ...direct, app_id: 'APPTEST' }, 'UBOB')).toBe(false);
  expect(getRepairJob({ ...event, text: '他让我说「帮我开个 PR」' }, repo)).toBeNull();
  expect(getRepairJob({ ...event, text: '帮我开个 PR owner/test：修 README' }, repo)?.threadTs).toBe(event.thread_ts);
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

test('retains personal read access only from the bot-authored source block', async () => {
  jest.mocked(getInvestigationDmThread).mockResolvedValue([
    { ...original, blocks: [{ ...original.blocks[0], block_id: 'shadow_owner_source' }, original.blocks[1]] },
  ]);
  expect(await resolveShadowFollowUp(event, 'UBOT')).toMatchObject({ job: { shadowReader: 'UBOB' } });
});

test('combines Slack-translated headings, lists, links and code without including evidence', async () => {
  const blocks = [
    { ...original.blocks[0], block_id: 'shadow_owner_source' },
    { type: 'context', block_id: 'gengar_answer', elements: [{ type: 'plain_text', text: '模拟回复' }] },
    { type: 'header', text: { type: 'plain_text', text: 'Review' } },
    { type: 'rich_text', elements: [
      { type: 'rich_text_list', elements: [{ type: 'rich_text_section', elements: [
        { type: 'link', text: 'PR', url: 'https://github.com' }, { type: 'text', text: ' ok' },
      ] }] },
      { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'foo()' }] },
    ] },
    { type: 'context', block_id: 'gengar_extra_1', elements: [{ type: 'plain_text', text: '依据' }] },
    { type: 'markdown', text: 'separate evidence' },
  ] as DmBlocks;
  jest.mocked(getInvestigationDmThread).mockResolvedValue([{ ...original, blocks }]);
  expect(await resolveShadowFollowUp(event, 'UBOT')).toMatchObject({ job: { shadowReader: 'UBOB',
    shadowFollowUp: { previousDraft: 'Review\n- [PR](https://github.com) ok\nfoo()' } } });
});
