import { redis } from '@/lib/upstash/upstash';
import { postEphemeralMessage } from '@/lib/slack/gengar-bolt';
import { acknowledgeFeedback, inviteFeedback, shouldInviteFeedback } from './feedback';

jest.mock('@/lib/upstash/upstash', () => ({ redis: { eval: jest.fn() } }));
jest.mock('@/lib/slack/gengar-bolt', () => ({ postEphemeralMessage: jest.fn() }));

beforeEach(() => jest.clearAllMocks());

const job = { id: 'EvTest', channel: 'CTEST', requester: 'UREQUESTER', threadTs: '100.001',
  messageTs: '100.002', text: 'Check the request' };

test('samples consistently per thread and handles disabled sampling', () => {
  const first = shouldInviteFeedback('CTEST', '100.001', 20);
  expect(shouldInviteFeedback('CTEST', '100.001', 20)).toBe(first);
  expect(shouldInviteFeedback('CTEST', '100.001', 0)).toBe(false);
  expect(shouldInviteFeedback('CTEST', '100.001', 100)).toBe(true);
});

test('reserves one invitation per result and sends it only to the requester', async () => {
  jest.mocked(redis.eval).mockResolvedValueOnce(1).mockResolvedValueOnce(0);
  await inviteFeedback(job, '100.003', 'Use the newer request', 100);
  await inviteFeedback(job, '100.003', 'Use the newer request', 100);
  expect(postEphemeralMessage).toHaveBeenCalledTimes(1);
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UREQUESTER', '这条回复帮到你了吗？', [
    expect.objectContaining({ type: 'section' }),
    expect.objectContaining({ type: 'actions', elements: [1, 2, 3, 4, 5].map(score =>
      expect.objectContaining({ action_id: `bob_agent_feedback_${score}` })) }),
  ], '100.001');
  expect(jest.mocked(redis.eval).mock.calls[0][2]?.[0]).toEqual(expect.stringContaining('"answer":"Use the newer request"'));
});

test('sends the acknowledgement to the thread and uses the webhook only to dismiss the invitation', async () => {
  const responseUrl = 'https://hooks.slack.com/actions/example';
  const webhook = jest.spyOn(global, 'fetch').mockResolvedValue(new Response());
  try {
    await acknowledgeFeedback(job.channel, job.requester, job.threadTs, responseUrl, '收到，谢了。');
    expect(postEphemeralMessage).toHaveBeenCalledWith(job.channel, job.requester, '收到，谢了。', undefined, job.threadTs);
    const [target, options] = webhook.mock.calls[0];
    expect(String(target)).toBe(responseUrl);
    expect(options?.body).toBe(JSON.stringify({ delete_original: true }));
    expect(jest.mocked(postEphemeralMessage).mock.invocationCallOrder[0]).toBeLessThan(webhook.mock.invocationCallOrder[0]);
  } finally {
    webhook.mockRestore();
  }
});
