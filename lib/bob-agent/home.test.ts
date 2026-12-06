import { getThreadMessage, publishView } from '@/lib/slack/gengar-bolt';
import { redis } from '@/lib/upstash/upstash';
import { addHomeItem, publishPilotHome } from './home';

jest.mock('@/lib/slack/gengar-bolt', () => ({ getThreadMessage: jest.fn(), publishView: jest.fn() }));
jest.mock('@/lib/upstash/upstash', () => ({ redis: { eval: jest.fn() } }));

beforeEach(() => jest.clearAllMocks());

test('stores the clicked reply separately from the thread and other handoffs in that thread', async () => {
  const original = process.env.BOB_AGENT_PILOT_EXTRAS;
  process.env.BOB_AGENT_PILOT_EXTRAS = '1';
  try {
    await addHomeItem('UBOB', 'CTEST', 'handoff', '123.001', '第一条排查结论', '123.002');
    await addHomeItem('UBOB', 'CTEST', 'handoff', '123.001', '第二条排查结论', '123.003');

    const entries = jest.mocked(redis.eval).mock.calls.map(([, , args]) => JSON.parse(String(args?.[1])));
    expect(entries).toMatchObject([
      { id: 'handoff:123.002', threadTs: '123.001', replyTs: '123.002', message: '第一条排查结论' },
      { id: 'handoff:123.003', threadTs: '123.001', replyTs: '123.003', message: '第二条排查结论' },
    ]);
  } finally {
    if (original === undefined) delete process.env.BOB_AGENT_PILOT_EXTRAS;
    else process.env.BOB_AGENT_PILOT_EXTRAS = original;
  }
});

test('renders the clicked reply with safe Slack formatting and uses the opening message for older items', async () => {
  const message = 'Calendar 已显示 appt。\n保留原文 <@UOTHER> & <https://example.com|link>';
  jest.mocked(redis.eval).mockResolvedValueOnce([
    { id: 'handoff:123.002', label: '转人工', threadTs: '123.001', replyTs: '123.002', message, time: 2 },
    { id: 'handoff:124.001', label: '转人工', threadTs: '124.001', time: 1 },
  ]);
  jest.mocked(getThreadMessage).mockResolvedValueOnce('旧待办的原始提问');

  await publishPilotHome('UBOB', 'CTEST');

  expect(getThreadMessage).toHaveBeenCalledTimes(1);
  expect(getThreadMessage).toHaveBeenCalledWith('CTEST', '124.001', '124.001');
  expect(publishView).toHaveBeenCalledWith('UBOB', expect.objectContaining({
    blocks: expect.arrayContaining([
      { type: 'divider' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: '*转人工*' }] },
      expect.objectContaining({ text: { type: 'mrkdwn', verbatim: true,
        text: 'Calendar 已显示 appt。\n保留原文 &lt;@UOTHER&gt; &amp; &lt;https://example.com|link&gt;' },
        accessory: expect.objectContaining({ action_id: 'bob_agent_home_done', value: 'handoff:123.002' }) }),
      { type: 'context', elements: [
        { type: 'mrkdwn', text: '<https://app.slack.com/archives/CTEST/p123002?thread_ts=123.001|查看原 thread>' },
      ] },
      expect.objectContaining({ text: { type: 'mrkdwn', verbatim: true, text: '旧待办的原始提问' } }),
    ]),
  }));
});
