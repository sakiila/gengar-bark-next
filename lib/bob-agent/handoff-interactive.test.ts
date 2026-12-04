import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import handler from '@/pages/api/gengar/interactive';
import { handleHandoff } from './handoff';
import mcpActionsHandler from '@/pages/api/gengar/mcp-actions';
import { postEphemeralMessage } from '@/lib/slack/gengar-bolt';
import { confirmApproval, queueOneClickApproval, sendApprovalFeedback } from './approval';

jest.mock('./handoff', () => ({
  answerBlockId: 'bob_agent_answer', handoffAction: 'bob_agent_handoff',
  threadHandoffAction: 'bob_agent_thread_handoff', handleHandoff: jest.fn(),
}));
jest.mock('@/pages/api/gengar/mcp-actions', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('@/lib/slack/gengar-bolt', () => ({ postEphemeralMessage: jest.fn() }));
jest.mock('./approval', () => ({
  ...jest.requireActual('./approval'), queueOneClickApproval: jest.fn(), confirmApproval: jest.fn(), sendApprovalFeedback: jest.fn(),
}));

const config = {
  SLACK_SIGNING_SECRET: 'test-secret', BOB_AGENT_TEAM_ID: 'TTEST', BOB_AGENT_CHANNEL_ID: 'CTEST',
  BOB_AGENT_USER_ID: 'UBOB', BOB_AGENT_WORKER_TOKEN: 'x'.repeat(32),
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
    message: { thread_ts: '123.45', blocks: [
      { ...answer, block_id: 'bob_agent_answer' },
    ] },
  };
  expect((await interact(input)).res.status).toHaveBeenCalledWith(200);
  expect(handleHandoff).toHaveBeenCalledWith('EvTest', 'CTEST', 'UOTHER', 'UBOB',
    { messageTs: '123.47', threadTs: '123.45', answer: 'Short <answer> &lt;' });
  expect((await interact({ ...input, message: { ...input.message, thread_ts: '123.40' } })).res.status).toHaveBeenCalledWith(403);
  expect(handleHandoff).toHaveBeenCalledTimes(1);
});

test('still routes existing Slack MCP actions with the parsed form payload', async () => {
  const payload = { ...click, actions: [{ action_id: 'mcp_test_connection' }] };
  const { res, req } = await interact(payload);
  expect(mcpActionsHandler).toHaveBeenCalledWith(req, res);
  expect(JSON.parse(req.body.payload)).toEqual(payload);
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

test('shows verification steps only to the pilot member who clicked', async () => {
  const input = { ...click, message: { thread_ts: '123.45' },
    actions: [{ action_id: 'bob_agent_verification', value: 'Check the test order.' }] };
  expect((await interact(input)).res.status).toHaveBeenCalledWith(200);
  expect(postEphemeralMessage).toHaveBeenCalledWith('CTEST', 'UREQUESTER', '怎么验证',
    [{ type: 'section', text: { type: 'plain_text', text: 'Check the test order.' } }], '123.45');
  expect((await interact({ ...input, channel: { id: 'COTHER' } })).res.status).toHaveBeenCalledWith(403);
  expect(postEphemeralMessage).toHaveBeenCalledTimes(1);
});
