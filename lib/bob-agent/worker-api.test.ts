import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '@/pages/api/gengar/bob-agent';
import { claimMention, completeMention, getLeasedMention, markPublication, reserveCard, saveCard, storeDraft } from './queue';
import { saveHandoff } from './handoff';
import { rememberThreadAnswer } from './thread-work';
import { canShareShadowDraft, postBlockMessage, postEphemeralMessage, sendInvestigationDm, updateBlockMessage } from '@/lib/slack/gengar-bolt';

jest.mock('@/lib/upstash/upstash', () => ({ redis: { set: jest.fn() } }));
const mockIdentity = jest.fn();
const mockReplies = jest.fn();
jest.mock('@slack/web-api', () => ({
  WebClient: jest.fn(() => ({ auth: { test: mockIdentity }, conversations: { replies: mockReplies } })),
}));

jest.mock('./queue', () => ({
  claimMention: jest.fn(), completeMention: jest.fn(), getLeasedMention: jest.fn(), markPublication: jest.fn(), storeDraft: jest.fn(),
  reserveCard: jest.fn(), saveCard: jest.fn(),
}));
jest.mock('./handoff', () => ({
  answerBlockId: 'bob_agent_answer', threadHandoffAction: 'bob_agent_thread_handoff',
  pilotHandoffAction: 'bob_agent_pilot_handoff', saveHandoff: jest.fn(),
}));
jest.mock('./thread-work', () => ({ ...jest.requireActual('./thread-work'), rememberThreadAnswer: jest.fn() }));
jest.mock('@/lib/slack/gengar-bolt', () => ({
  getThreadReplies: jest.fn(), postBlockMessage: jest.fn(), updateBlockMessage: jest.fn(),
  canShareShadowDraft: jest.fn(), sendInvestigationDm: jest.fn(), postEphemeralMessage: jest.fn(async () => ({ ok: true })),
}));

const token = 'test-only-worker-token'.repeat(2);
const draft = { status: 'draft' as const, findings: 'Found the code path', reply: 'I traced the code path',
  requesterReply: 'I found where it is handled', requesterEvidence: 'The payment handler invokes fulfillment after payment succeeds.' };
const submission = { action: 'finish', id: 'EvTest', lease: 'a'.repeat(36), draft };
const job = { id: 'EvTest', channel: 'CTEST', requester: 'UREQUESTER', threadTs: '123.45', messageTs: '123.46', text: 'Test' };
const saved = { job, draft, dmSent: false, threadSent: false };
const config = { BOB_AGENT_SHADOW: '0', SLACK_USER_TOKEN: 'test-owner-token', BOB_AGENT_TEAM_ID: 'TTEST', BOB_AGENT_CHANNEL_ID: 'CTEST',
  BOB_AGENT_USER_ID: 'UBOB', BOB_AGENT_WORKER_TOKEN: token, BOB_AGENT_PILOT_EXTRAS: '0' };
const original = { ...process.env };

async function finish(body: object, auth = token, json = jest.fn()) {
  const req = { method: 'POST', body, headers: { authorization: `Bearer ${auth}` } };
  const res = { json, status: jest.fn().mockReturnThis(), end: jest.fn(), setHeader: jest.fn() };
  await handler(req as NextApiRequest, res as unknown as NextApiResponse);
  return res.status.mock.calls[0][0];
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(process.env, config);
  jest.mocked(storeDraft).mockResolvedValue(saved);
  jest.mocked(reserveCard).mockResolvedValue({ ts: '123.49' });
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

test.each([true, false])('sends a shadow reply only to Bob if channel access is still valid: %s', async allowed => {
  jest.mocked(canShareShadowDraft).mockResolvedValueOnce(allowed);
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved, job: { ...job, shadow: true, channel: 'CANOTHER' } });
  expect(await finish(submission)).toBe(204);
  expect(canShareShadowDraft).toHaveBeenCalledWith('CANOTHER', 'UBOB');
  if (allowed) {
    expect(sendInvestigationDm).toHaveBeenCalledWith('UBOB',
      'https://app.slack.com/archives/CANOTHER/p12346?thread_ts=123.45',
      [`模拟回复\n${draft.requesterReply}`, `依据\n${draft.requesterEvidence}`], true);
  } else {
    expect(sendInvestigationDm).not.toHaveBeenCalled();
  }
  expect(saveHandoff).not.toHaveBeenCalled();
  expect(postBlockMessage).not.toHaveBeenCalled();
  expect(updateBlockMessage).not.toHaveBeenCalled();
  expect(postEphemeralMessage).not.toHaveBeenCalled();
  expect(completeMention).toHaveBeenCalled();
});

test('delivers a shadow continuation only inside the saved DM thread', async () => {
  const destination = { dmChannel: 'DDM', dmThreadTs: '123.000001', previousDraft: 'Earlier answer' };
  jest.mocked(canShareShadowDraft).mockResolvedValueOnce(true);
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved, job: { ...job, channel: 'CSOURCE', shadow: true, shadowFollowUp: destination } });
  expect(await finish(submission)).toBe(204);
  expect(sendInvestigationDm).toHaveBeenCalledWith('UBOB',
    'https://app.slack.com/archives/CSOURCE/p12346?thread_ts=123.45',
    [`追问回复\n${draft.requesterReply}`, `依据\n${draft.requesterEvidence}`], true, destination);
  expect(sendInvestigationDm).toHaveBeenCalledTimes(1);
  expect(postBlockMessage).not.toHaveBeenCalled();
  expect(updateBlockMessage).not.toHaveBeenCalled();
  expect(postEphemeralMessage).not.toHaveBeenCalled();
  expect(saveHandoff).not.toHaveBeenCalled();
});

test('delivers the saved draft to the configured person, regardless of caller-supplied recipient fields', async () => {
  expect(await finish({ ...submission, user: 'UOTHER', channel: 'COTHER' })).toBe(204);
  expect(sendInvestigationDm).toHaveBeenCalledWith('UBOB', 'https://app.slack.com/archives/CTEST/p12346',
    ['调查结论\nFound the code path', '回复草稿\nI traced the code path']);
  expect(saveHandoff).toHaveBeenCalledWith(job, 'I found where it is handled');
  expect(updateBlockMessage).toHaveBeenCalledWith('CTEST', '123.49',
    expect.arrayContaining([
      expect.objectContaining({
        type: 'layout', block_id: 'bob_agent_answer', grid_lines: 'none',
        rows: [{ items: [{ block: { type: 'section', text: { type: 'mrkdwn', text: 'I found where it is handled', verbatim: true } } }] }],
      }),
      { type: 'actions', block_id: 'bob_agent_result_EvTest', elements: [
        { type: 'button', text: { type: 'plain_text', text: '转人工' }, action_id: 'bob_agent_thread_handoff', value: 'EvTest:123.46:123.45' },
        { type: 'button', text: { type: 'plain_text', text: '查看依据' }, style: 'primary',
          action_id: 'bob_agent_verification', value: draft.requesterEvidence },
      ] },
    ]),
    'I found where it is handled');
  expect(completeMention).toHaveBeenCalledWith(job.id, submission.lease);
});

test('shows only handoff when there is no shareable evidence', async () => {
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved, draft: {
    ...draft, requesterEvidence: '  ', verification: 'Legacy instructions are not evidence.',
  } });
  expect(await finish(submission)).toBe(204);
  expect(updateBlockMessage).toHaveBeenCalledWith('CTEST', '123.49', [
    expect.objectContaining({ type: 'layout' }),
    expect.objectContaining({ elements: [expect.objectContaining({ action_id: 'bob_agent_thread_handoff' })] }),
  ], draft.requesterReply);
});

test('adds a requester-only recheck button to completed pilot results', async () => {
  process.env.BOB_AGENT_PILOT_EXTRAS = '1';
  expect(await finish(submission)).toBe(204);
  expect(updateBlockMessage).toHaveBeenCalledWith('CTEST', '123.49', expect.arrayContaining([
    expect.objectContaining({ elements: expect.arrayContaining([
      { type: 'button', text: { type: 'plain_text', text: '再查一次' }, action_id: 'bob_agent_recheck',
        value: 'EvTest', visible_to_user_ids: ['UREQUESTER'] },
    ]) }),
  ]), draft.requesterReply);
  expect(rememberThreadAnswer).toHaveBeenCalledWith(job, '123.49', draft.requesterReply, undefined);
});

test('edits the existing card with one-click approval for the pinned PR revision', async () => {
  const approvalSnapshot = { url: 'https://github.com/MoeGolibrary/moego/pull/42/files', head: 'a'.repeat(40), login: 'bob' };
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved,
    job: { ...job, text: '请看这个 PR：https://github.com/MoeGolibrary/moego/pull/42' }, draft: { ...draft, approvalSnapshot } });
  expect(await finish(submission)).toBe(204);
  expect(updateBlockMessage).toHaveBeenCalledWith('CTEST', '123.49', [
    expect.objectContaining({ type: 'layout', grid_lines: 'none' }),
    expect.objectContaining({ elements: [
      expect.objectContaining({ action_id: 'bob_agent_thread_handoff' }),
      { type: 'button', text: { type: 'plain_text', text: '直接 A' }, action_id: 'bob_agent_one_click_approval',
        accessibility_label: '直接 Approve 版本 aaaaaaaaaaaa', value: JSON.stringify(approvalSnapshot) },
    ] }),
  ], 'I found where it is handled');
});

test('does not offer one-click approval without a snapshot for the same PR', async () => {
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved,
    job: { ...job, text: '请看这个 PR：https://github.com/MoeGolibrary/moego/pull/42' },
    draft: { ...draft, approvalSnapshot: { url: 'https://github.com/MoeGolibrary/moego/pull/43/files', head: 'a'.repeat(40), login: 'bob' } },
  });
  expect(await finish(submission)).toBe(204);
  expect(updateBlockMessage).toHaveBeenCalledWith('CTEST', '123.49', [
    expect.objectContaining({ type: 'layout', grid_lines: 'none' }),
    expect.objectContaining({ elements: [expect.objectContaining({ action_id: 'bob_agent_thread_handoff' })] }),
  ], 'I found where it is handled');
});

test('keeps code readable while escaping Slack control syntax in the public answer', async () => {
  const answer = '检查 `status`、<@UOTHER> 和 &lt;';
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved, draft: { ...draft, requesterReply: answer } });
  expect(await finish(submission)).toBe(204);
  expect(saveHandoff).toHaveBeenCalledWith(job, answer);
  const escaped = '检查 `status`、&lt;@UOTHER&gt; 和 &amp;lt;';
  expect(updateBlockMessage).toHaveBeenCalledWith('CTEST', '123.49', expect.arrayContaining([
    expect.objectContaining({ type: 'layout', block_id: 'bob_agent_answer',
      fallback: [{ type: 'section', text: { type: 'mrkdwn', text: escaped, verbatim: true } }],
    }),
  ]), escaped);
});

test('accepts progress only for the current pilot lease and a known stage', async () => {
  const progress = { ...submission, action: 'progress', stage: 'code' };
  jest.mocked(getLeasedMention).mockResolvedValueOnce(job);
  expect(await finish(progress)).toBe(204);
  expect(postBlockMessage).not.toHaveBeenCalled();
  expect(await finish({ ...progress, stage: 'say anything' })).toBe(400);
  jest.mocked(getLeasedMention).mockResolvedValueOnce(null);
  expect(await finish(progress)).toBe(409);
  expect(updateBlockMessage).not.toHaveBeenCalled();
});

test('posts one result as the first reply for a new mention', async () => {
  jest.mocked(reserveCard).mockResolvedValueOnce({ create: true });
  jest.mocked(postBlockMessage).mockResolvedValueOnce({ ok: true, ts: '123.49' });
  jest.mocked(saveCard).mockResolvedValueOnce(true);
  expect(await finish(submission)).toBe(204);
  expect(postBlockMessage).toHaveBeenCalledWith('CTEST', '123.45', [expect.objectContaining({ type: 'layout' }),
    expect.objectContaining({ type: 'actions', block_id: 'bob_agent_result_EvTest' })], draft.requesterReply);
  expect(postBlockMessage).toHaveBeenCalledTimes(1);
  expect(updateBlockMessage).not.toHaveBeenCalled();
});

test('an unchanged recheck tells the requester privately without posting a new result', async () => {
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved, job: {
    ...job, recheck: { replyTs: '123.47', previousAnswer: 'Same finding' },
  }, draft: { ...draft, recheckUnchanged: true } });
  expect(await finish(submission)).toBe(204);
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UREQUESTER', '我又看了一遍，结论没变。', undefined, '123.45');
  expect(postBlockMessage).not.toHaveBeenCalled();
  expect(updateBlockMessage).not.toHaveBeenCalled();
  expect(sendInvestigationDm).not.toHaveBeenCalled();
});

test('retries a failed thread publication without resending the owner DM', async () => {
  jest.mocked(updateBlockMessage).mockRejectedValueOnce(new Error('Slack unavailable'));
  expect(await finish(submission)).toBe(503);
  expect(markPublication).toHaveBeenCalledWith(job.id, submission.lease, 'dmSent');
  expect(completeMention).not.toHaveBeenCalled();
  jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved, dmSent: true });
  expect(await finish(submission)).toBe(204);
  expect(sendInvestigationDm).toHaveBeenCalledTimes(1);
  expect(markPublication).toHaveBeenCalledWith(job.id, submission.lease, 'threadSent');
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

describe('owner-authorized private channel without Gengar', () => {
  const privateJob = { ...job, channel: 'CPRIVATE', shadow: true as const, shadowReader: 'UBOB' };
  beforeEach(() => {
    process.env.BOB_AGENT_SHADOW = '1';
    mockIdentity.mockResolvedValue({ user_id: 'UBOB', team_id: 'TTEST' });
    mockReplies.mockResolvedValue({ messages: [{ ts: job.threadTs, user: 'UCOLLEAGUE', text: 'source' }] });
    jest.mocked(claimMention).mockResolvedValue({ job: privateJob, result: null, lease: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });
    jest.mocked(storeDraft).mockResolvedValue({ ...saved, job: privateJob });
  });

  test('reads the source for the worker and rechecks access before DM only', async () => {
    const json = jest.fn();
    expect(await finish({ action: 'claim' }, token, json)).toBe(200);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({
      thread: [{ author: 'UCOLLEAGUE', text: 'source' }], approvalUrl: undefined,
    }));
    expect(await finish({ ...submission, user: 'UOTHER' })).toBe(204);
    expect(mockReplies).toHaveBeenCalledTimes(2);
    expect(mockReplies).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'CPRIVATE', ts: job.threadTs, limit: 1 }));
    expect(canShareShadowDraft).not.toHaveBeenCalled();
    expect(sendInvestigationDm).toHaveBeenCalledWith('UBOB', expect.any(String), expect.any(Array), true, undefined, true);
    expect(postBlockMessage).not.toHaveBeenCalled();
    expect(postEphemeralMessage).not.toHaveBeenCalled();
    expect(updateBlockMessage).not.toHaveBeenCalled();
    expect(saveHandoff).not.toHaveBeenCalled();
  });

  test.each([['UOTHER', 'TTEST'], ['UBOB', 'TOTHER']])('rejects mismatched identity %s %s', async (user_id, team_id) => {
    mockIdentity.mockResolvedValue({ user_id, team_id });
    expect(await finish({ action: 'claim' })).toBe(204);
    expect(mockReplies).not.toHaveBeenCalled();
    expect(completeMention).toHaveBeenCalled();
  });

  test('drops the draft if Slack access was revoked', async () => {
    mockReplies.mockRejectedValueOnce({ data: { error: 'channel_not_found' } });
    expect(await finish(submission)).toBe(204);
    expect(sendInvestigationDm).not.toHaveBeenCalled();
    expect(postBlockMessage).not.toHaveBeenCalled();
  });
});

test('confirm mode offers only the public answer for an internal channel outside the pilot', async () => {
  process.env.BOB_AGENT_SHADOW = '1';
  process.env.BOB_AGENT_CONFIRM = '1';
  const set = require('@/lib/upstash/upstash').redis.set.mockResolvedValue('OK');
  try {
    jest.mocked(canShareShadowDraft).mockResolvedValueOnce(true);
    jest.mocked(storeDraft).mockResolvedValueOnce({ ...saved, job: { ...job, shadow: true, channel: 'CANOTHER' } });
    expect(await finish(submission)).toBe(204);
    expect(sendInvestigationDm).toHaveBeenCalledWith('UBOB', expect.any(String),
      [`回复草稿\n${draft.requesterReply}`, `依据\n${draft.requesterEvidence}`], true, undefined, false, expect.any(Array));
    expect(set.mock.calls[0][1]).toEqual({ user: 'UBOB', team: 'TTEST', channel: 'CANOTHER',
      threadTs: job.threadTs, reply: draft.requesterReply });
    expect(postBlockMessage).not.toHaveBeenCalled();
  } finally {
    delete process.env.BOB_AGENT_CONFIRM;
  }
});
