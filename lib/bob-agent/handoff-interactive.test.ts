import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '@/pages/api/gengar/interactive';
import { handleHandoff } from './handoff';
import { postEphemeralMessage } from '@/lib/slack/gengar-bolt';
import { confirmApproval, queueOneClickApproval, sendApprovalFeedback } from './approval';
import { acknowledgeFeedback, openFeedbackReason, saveFeedback, saveFeedbackReason } from './feedback';
import { queueAndReact, queueRecheck } from './thread-work';
import { markHomeItemDone, publishPilotHome } from './home';

jest.mock('./handoff', () => ({
  answerBlockId: 'bob_agent_answer', handoffAction: 'bob_agent_handoff',
  threadHandoffAction: 'bob_agent_thread_handoff', handleHandoff: jest.fn(),
}));
jest.mock('@/lib/slack/gengar-bolt', () => ({ postEphemeralMessage: jest.fn() }));
jest.mock('./approval', () => ({
  ...jest.requireActual('./approval'), queueOneClickApproval: jest.fn(), confirmApproval: jest.fn(), sendApprovalFeedback: jest.fn(),
}));
jest.mock('./feedback', () => ({
  ...jest.requireActual('./feedback'), saveFeedback: jest.fn(), acknowledgeFeedback: jest.fn(),
  openFeedbackReason: jest.fn(async () => {}), saveFeedbackReason: jest.fn(),
}));
jest.mock('./thread-work', () => ({ ...jest.requireActual('./thread-work'), queueAndReact: jest.fn(), queueRecheck: jest.fn() }));
jest.mock('./home', () => ({ ...jest.requireActual('./home'), markHomeItemDone: jest.fn(), publishPilotHome: jest.fn() }));

const config = {
  SLACK_SIGNING_SECRET: 'test-secret', BOB_AGENT_TEAM_ID: 'TTEST', BOB_AGENT_CHANNEL_ID: 'CTEST',
  BOB_AGENT_USER_ID: 'UBOB', BOB_AGENT_WORKER_TOKEN: 'x'.repeat(32),
  BOB_AGENT_PILOT_EXTRAS: '0',
};
const original = { ...process.env };
const click = {
  type: 'block_actions', team: { id: 'TTEST' }, user: { id: 'UREQUESTER' }, channel: { id: 'CTEST' },
  actions: [{ action_id: 'bob_agent_handoff', value: 'EvTest' }],
};

async function interact(payload: object, signed = true) {
  const raw = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const stamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', signed ? config.SLACK_SIGNING_SECRET : 'wrong').update(`v0:${stamp}:${raw}`).digest('hex');
  const req = Object.assign(Readable.from([raw]), { method: 'POST',
    headers: { 'x-slack-signature': `v0=${signature}`, 'x-slack-request-timestamp': stamp },
  }) as unknown as NextApiRequest;
  const res = { status: jest.fn().mockReturnThis(), end: jest.fn(), send: jest.fn() };
  await handler(req, res as unknown as NextApiResponse);
  return { res, req };
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(process.env, config);
});

afterEach(() => {
  for (const key of Object.keys(config)) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

test('acknowledges a signed pilot click before forwarding to the configured Bob', async () => {
  const { res } = await interact(click);
  expect(res.status).toHaveBeenCalledWith(200);
  expect(handleHandoff).toHaveBeenCalledWith('EvTest', 'CTEST', 'UREQUESTER', 'UBOB');
  expect(res.end.mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(handleHandoff).mock.invocationCallOrder[0]);
});

test('rejects an invalid signature', async () => {
  expect((await interact(click, false)).res.status).toHaveBeenCalledWith(403);
  expect(handleHandoff).not.toHaveBeenCalled();
});

test('queues an authenticated recheck from the pilot result and replies privately', async () => {
  process.env.BOB_AGENT_PILOT_EXTRAS = '1';
  jest.mocked(queueRecheck).mockResolvedValueOnce('queued').mockResolvedValueOnce('duplicate');
  const button = { ...click, actions: [{ action_id: 'bob_agent_recheck', value: 'EvTest' }],
    container: { type: 'message', message_ts: '123.049' },
    message: { ts: '123.049', thread_ts: '123.001' } };
  expect((await interact(button, false)).res.status).toHaveBeenCalledWith(403);
  expect((await interact({ ...button, channel: { id: 'COTHER' } })).res.status).toHaveBeenCalledWith(403);
  expect((await interact(button)).res.status).toHaveBeenCalledWith(200);
  expect(queueRecheck).toHaveBeenCalledWith('CTEST', '123.049', 'UREQUESTER', '123.001');
  expect(postEphemeralMessage).toHaveBeenLastCalledWith('CTEST', 'UREQUESTER', '收到，我再看看。', undefined, '123.001');
  await interact(button);
  expect(postEphemeralMessage).toHaveBeenLastCalledWith('CTEST', 'UREQUESTER',
    '这次已经点过了。有新信息的话，发在这条 thread 里再点。', undefined, '123.001');
});

test('records a rating from a signed ephemeral click and acknowledges the voter privately', async () => {
  const value = 'a'.repeat(64);
  jest.mocked(saveFeedback).mockResolvedValueOnce({ threadTs: '123.45', first: true, score: 4 });
  const rating = { ...click, container: { is_ephemeral: true },
    actions: [{ action_id: 'bob_agent_feedback_4', value }], response_url: 'https://hooks.slack.com/actions/example' };
  const { res } = await interact(rating);
  expect(res.status).toHaveBeenCalledWith(200);
  expect(saveFeedback).toHaveBeenCalledWith(value, 'CTEST', 'UREQUESTER', 4);
  expect(acknowledgeFeedback).toHaveBeenCalledWith('CTEST', 'UREQUESTER', '123.45', rating.response_url, '收到，谢了。');
  expect((await interact({ ...rating, container: { is_ephemeral: false } })).res.status).toHaveBeenCalledWith(403);
  expect(saveFeedback).toHaveBeenCalledTimes(1);
});

test('asks for a reason once after a low rating and saves it from the voter', async () => {
  process.env.BOB_AGENT_PILOT_EXTRAS = '1';
  const id = 'a'.repeat(64);
  jest.mocked(saveFeedback).mockResolvedValueOnce({ threadTs: '123.45', first: true, score: 2 })
    .mockResolvedValueOnce({ threadTs: '123.45', first: false, score: 2 });
  const rating = { ...click, trigger_id: 'trigger', container: { is_ephemeral: true },
    actions: [{ action_id: 'bob_agent_feedback_2', value: id }] };
  await interact(rating);
  await interact(rating);
  expect(openFeedbackReason).toHaveBeenCalledTimes(1);
  expect(openFeedbackReason).toHaveBeenCalledWith('trigger', id);
  await interact({ ...click, type: 'view_submission', view: { callback_id: 'bob_agent_feedback_reason',
    private_metadata: id, state: { values: { reason: { choice: { selected_option: { value: 'tone' } } } } } } });
  expect(saveFeedbackReason).toHaveBeenCalledWith(id, 'CTEST', 'UREQUESTER', 'tone', undefined);
});

test('the message shortcut uses the selected message and original thread', async () => {
  process.env.BOB_AGENT_PILOT_EXTRAS = '1';
  await interact({ ...click, type: 'message_action', callback_id: 'bob_agent_delegate_message',
    message: { ts: '123.456', thread_ts: '123.001', text: '看下 CS-1234' } });
  expect(queueAndReact).toHaveBeenCalledWith(expect.objectContaining({
    channel: 'CTEST', requester: 'UREQUESTER', threadTs: '123.001', messageTs: '123.456', intent: 'cs_ticket',
  }));
});

test('only Bob can complete an item in the private Gengar Home', async () => {
  const input = { ...click, view: { type: 'home' }, actions: [{ action_id: 'bob_agent_home_done', value: 'cs_ticket:123.45' }] };
  expect((await interact(input)).res.status).toHaveBeenCalledWith(403);
  expect((await interact({ ...input, team: { id: 'TOTHER' }, user: { id: 'UBOB' } })).res.status).toHaveBeenCalledWith(403);
  expect(markHomeItemDone).not.toHaveBeenCalled();
  await interact({ ...input, user: { id: 'UBOB' } });
  expect(markHomeItemDone).toHaveBeenCalledWith('UBOB', 'CTEST', 'cs_ticket:123.45');
  expect(publishPilotHome).toHaveBeenCalledWith('UBOB', 'CTEST');
});

test('rejects clicks outside the pilot channel', async () => {
  expect((await interact({ ...click, channel: { id: 'COTHER' } })).res.status).toHaveBeenCalledWith(403);
  expect(handleHandoff).not.toHaveBeenCalled();
});

test.each(['section', 'layout'])('passes the thread source from a signed %s reply click', async (type) => {
  const text = { type: 'mrkdwn', text: 'Short &lt;answer&gt; &amp;lt;' };
  const answer = type === 'layout'
    ? { type, rows: [{ items: [{ block: { type: 'section', text } }] }] }
    : { type, text };
  const input = { ...click, user: { id: 'UOTHER' },
    actions: [{ action_id: 'bob_agent_thread_handoff', value: 'EvTest:123.47:123.45' }],
    message: { ts: '123.49', thread_ts: '123.45', blocks: [
      { ...answer, block_id: 'bob_agent_answer' },
    ] },
  };
  expect((await interact(input)).res.status).toHaveBeenCalledWith(200);
  expect(handleHandoff).toHaveBeenCalledWith('EvTest', 'CTEST', 'UOTHER', 'UBOB',
    { messageTs: '123.47', threadTs: '123.45', replyTs: '123.49', answer: 'Short <answer> &lt;' });
  expect((await interact({ ...input, message: { ...input.message, thread_ts: '123.40' } })).res.status).toHaveBeenCalledWith(403);
  expect(handleHandoff).toHaveBeenCalledTimes(1);
});

test('acknowledges stale MCP controls without republishing Home', async () => {
  const payload = { ...click, user: { id: 'UBOB' }, view: { type: 'home' },
    actions: [{ action_id: 'mcp_refresh_home' }] };
  expect((await interact(payload)).res.status).toHaveBeenCalledWith(200);
  expect(publishPilotHome).not.toHaveBeenCalled();
  expect(postEphemeralMessage).not.toHaveBeenCalled();
});

const approvalSnapshot = { url: 'https://github.com/acme/repo/pull/42/files', head: 'a'.repeat(40), login: 'bob-fixture' };
const approvalClick = {
  ...click, message: { thread_ts: '123.45', ts: '123.47' },
  actions: [{ action_id: 'bob_agent_one_click_approval', value: JSON.stringify(approvalSnapshot) }],
};

test('only the configured Slack owner can begin or confirm a review', async () => {
  expect((await interact(approvalClick)).res.status).toHaveBeenCalledWith(200);
  const confirmation = { ...approvalClick, actions: [{ action_id: 'bob_agent_confirm_approval',
    value: '1'.repeat(64) + ':' + 'a'.repeat(36) }] };
  expect((await interact(confirmation)).res.status).toHaveBeenCalledWith(200);
  expect(queueOneClickApproval).not.toHaveBeenCalled();
  expect(confirmApproval).not.toHaveBeenCalled();
  expect(postEphemeralMessage).toHaveBeenCalledTimes(2);
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UREQUESTER', '只有 Bob 可以提交 Approve。', undefined, '123.45');
});

test('one signed owner click queues the pinned revision without a second confirmation', async () => {
  const ownerClick = { ...approvalClick, user: { id: 'UBOB' } };
  expect((await interact(ownerClick, false)).res.status).toHaveBeenCalledWith(403);
  expect(queueOneClickApproval).not.toHaveBeenCalled();
  expect((await interact(ownerClick)).res.status).toHaveBeenCalledWith(200);
  expect(queueOneClickApproval).toHaveBeenCalledWith('UBOB', 'CTEST', '123.45', '123.47', approvalSnapshot);
  expect(confirmApproval).not.toHaveBeenCalled();
  expect(sendApprovalFeedback).toHaveBeenCalledTimes(1);
});

test('asks for a fresh card instead of approving from an unpinned legacy button', async () => {
  const input = { ...approvalClick, user: { id: 'UBOB' },
    actions: [{ action_id: 'bob_agent_prepare_approval', value: approvalSnapshot.url }] };
  expect((await interact(input)).res.status).toHaveBeenCalledWith(200);
  expect(queueOneClickApproval).not.toHaveBeenCalled();
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UBOB', expect.stringContaining('旧版卡片'), undefined, '123.45');
});

test.each(['怎么验证', '查看依据'])('shows %s only to the pilot member who clicked', async (label) => {
  const input = { ...click, message: { thread_ts: '123.45' },
    actions: [{ action_id: 'bob_agent_verification', text: { type: 'plain_text', text: label }, value: 'The test order is paid.' }] };
  expect((await interact(input)).res.status).toHaveBeenCalledWith(200);
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UREQUESTER', label,
    [{ type: 'section', text: { type: 'plain_text', text: 'The test order is paid.' } }], '123.45');
  expect((await interact({ ...input, channel: { id: 'COTHER' } })).res.status).toHaveBeenCalledWith(403);
  expect(postEphemeralMessage).toHaveBeenCalledTimes(1);
});
