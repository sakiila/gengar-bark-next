import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '@/pages/api/gengar/bob-agent';
import { completeMention, storeDraft } from './queue';
import { saveHandoff } from './handoff';
import { postEphemeralMessage, sendInvestigationDm } from '@/lib/slack/gengar-bolt';

jest.mock('./queue', () => ({ claimMention: jest.fn(), completeMention: jest.fn(), storeDraft: jest.fn() }));
jest.mock('./handoff', () => ({ handoffAction: 'bob_agent_handoff', saveHandoff: jest.fn() }));
jest.mock('@/lib/slack/gengar-bolt', () => ({
  getThreadReplies: jest.fn(), postEphemeralMessage: jest.fn(), sendInvestigationDm: jest.fn(),
}));

const token = 'test-only-worker-token'.repeat(2);
const draft = { status: 'draft' as const, findings: 'Found the code path', reply: 'I traced the code path',
  requesterReply: 'I found where it is handled' };
const submission = { action: 'finish', id: 'EvTest', lease: 'a'.repeat(36), draft };
const job = { id: 'EvTest', channel: 'CTEST', requester: 'UREQUESTER', threadTs: '123.45', messageTs: '123.46', text: 'Test' };
const config = { BOB_AGENT_TEAM_ID: 'TTEST', BOB_AGENT_CHANNEL_ID: 'CTEST',
  BOB_AGENT_USER_ID: 'UBOB', BOB_AGENT_WORKER_TOKEN: token };
const original = { ...process.env };

async function finish(body: object, auth = token) {
  const req = { method: 'POST', body, headers: { authorization: `Bearer ${auth}` } };
  const res = { status: jest.fn().mockReturnThis(), end: jest.fn(), setHeader: jest.fn() };
  await handler(req as NextApiRequest, res as unknown as NextApiResponse);
  return res.status.mock.calls[0][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(process.env, config);
  jest.mocked(storeDraft).mockResolvedValue({ job, draft });
});

afterEach(() => {
  for (const key of Object.keys(config)) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

test('rejects an unauthenticated worker before touching the queue', async () => {
  expect(await finish(submission, 'wrong')).toBe(401);
  expect(storeDraft).not.toHaveBeenCalled();
  expect(sendInvestigationDm).not.toHaveBeenCalled();
});

test('delivers the saved draft to the configured person, regardless of caller-supplied recipient fields', async () => {
  expect(await finish({ ...submission, user: 'UOTHER', channel: 'COTHER' })).toBe(204);
  expect(sendInvestigationDm).toHaveBeenCalledWith('UBOB', 'https://app.slack.com/archives/CTEST/p12346',
    ['调查结论\nFound the code path', '回复草稿\nI traced the code path']);
  expect(saveHandoff).toHaveBeenCalledWith(job, 'I found where it is handled');
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UREQUESTER', 'I found where it is handled',
    expect.arrayContaining([
      { type: 'section', text: { type: 'plain_text', text: 'I found where it is handled' } },
      { type: 'actions', elements: [
        { type: 'button', text: { type: 'plain_text', text: '转人工' }, action_id: 'bob_agent_handoff', value: 'EvTest' },
      ] },
    ]),
    '123.45');
  expect(completeMention).toHaveBeenCalledWith(job.id, submission.lease);
});

test('links a top-level mention from a requester-only message when there is no existing thread', async () => {
  jest.mocked(storeDraft).mockResolvedValueOnce({ job: { ...job, threadTs: job.messageTs }, draft });
  expect(await finish(submission)).toBe(204);
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UREQUESTER', expect.any(String),
    expect.arrayContaining([expect.objectContaining({ type: 'context' })]), undefined);
});

test('completes the investigation when the requester is absent and Slack rejects ephemeral delivery', async () => {
  jest.mocked(postEphemeralMessage).mockRejectedValueOnce(new Error('user_not_in_channel'));
  expect(await finish(submission)).toBe(204);
  expect(completeMention).toHaveBeenCalledWith(job.id, submission.lease);
});

test('does not deliver work with a stale lease', async () => {
  jest.mocked(storeDraft).mockResolvedValueOnce(null);
  expect(await finish(submission)).toBe(409);
  expect(sendInvestigationDm).not.toHaveBeenCalled();
});

test('keeps the result eligible for retry when Slack delivery fails', async () => {
  jest.mocked(sendInvestigationDm).mockRejectedValueOnce(new Error('Slack unavailable'));
  expect(await finish(submission)).toBe(503);
  expect(completeMention).not.toHaveBeenCalled();
});
