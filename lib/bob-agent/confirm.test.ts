import { handleClick, preparePreview, sendAction, skipAction } from './confirm';
import { getPilotConfig } from './intake';
import { updateBlockMessage } from '@/lib/slack/gengar-bolt';

const mockStore = new Map();
const mockPost = jest.fn();
const mockAuth = jest.fn();
jest.mock('@/lib/upstash/upstash', () => ({ redis: {
  get: async (key: string) => mockStore.get(key),
  set: async (key: string, value: unknown, options: any) => {
    if (options.nx && mockStore.has(key)) return null;
    mockStore.set(key, value);
    return 'OK';
  },
} }));
jest.mock('@/lib/slack/gengar-bolt', () => ({ isOwnerBotDm: async () => true, updateBlockMessage: jest.fn() }));
jest.mock('@slack/web-api', () => ({ WebClient: jest.fn(() => ({
  auth: { test: mockAuth }, chat: { postMessage: mockPost },
  conversations: { replies: async () => ({ messages: [{ ts: '10.000001' }] }) },
})) }));

const job = { id: 'Ev1', channel: 'COTHER', threadTs: '10.000001', messageTs: '11.000001', text: 'private' };
const pilot = { user: 'UBOB', team: 'T1', botUser: 'UBOT', shadow: true, channel: 'CTEST',
  repairRepo: undefined, token: 'worker', usergroups: new Set<string>() } satisfies NonNullable<ReturnType<typeof getPilotConfig>>;
let click: any;
beforeEach(async () => {
  jest.clearAllMocks();
  mockStore.clear();
  process.env.BOB_AGENT_CONFIRM = '1';
  process.env.SLACK_USER_TOKEN = 'user';
  mockAuth.mockResolvedValue({ user_id: pilot.user, team_id: pilot.team });
  mockPost.mockResolvedValue({ ok: true, ts: '12.000001' });
  const blocks = await preparePreview(pilot, job, 'hello');
  click = { type: 'block_actions', user: { id: pilot.user }, team: { id: pilot.team }, channel: { id: 'DDM' },
    container: { type: 'message', channel_id: 'DDM', message_ts: '11.000002' },
    message: { user: 'UBOT', ts: '11.000002', blocks, text: 'Gengar 回复草稿' },
    actions: [{ action_id: sendAction, value: (blocks[1].elements[0] as any).value }] };
});

test('only one approved reply in original thread, using stored text', async () => {
  expect(mockPost).not.toHaveBeenCalled();
  await Promise.all([handleClick(click, pilot), handleClick(click, pilot)]);
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(mockPost).toHaveBeenCalledWith(expect.objectContaining({ channel: 'COTHER', thread_ts: job.threadTs,
    text: 'hello', reply_broadcast: false, blocks: [{ type: 'markdown', text: 'hello' }] }));
  expect(updateBlockMessage).toHaveBeenCalledTimes(1);
});

test.each(['expired', 'skip', 'identity', 'sender', 'disabled', 'workspace', 'bot'])('no post on %s', async reason => {
  if (reason === 'expired') mockStore.clear();
  if (reason === 'skip') click.actions[0].action_id = skipAction;
  if (reason === 'identity') mockAuth.mockResolvedValue({ user_id: 'UOTHER', team_id: pilot.team });
  if (reason === 'sender') click.user.id = 'UOTHER';
  if (reason === 'disabled') process.env.BOB_AGENT_CONFIRM = '0';
  if (reason === 'workspace') click.team.id = 'TOTHER';
  if (reason === 'bot') click.message.user = 'UOTHER';
  await handleClick(click, pilot);
  click.actions[0].action_id = sendAction;
  await handleClick(click, pilot);
  expect(mockPost).not.toHaveBeenCalled();
});

test('an ambiguous failure never retries the post', async () => {
  mockPost.mockRejectedValueOnce(new Error('timeout'));
  await handleClick(click, pilot);
  await handleClick(click, pilot);
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(jest.mocked(updateBlockMessage).mock.calls)).toContain('结果未知');
});
