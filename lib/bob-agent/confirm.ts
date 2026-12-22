import { createHash } from 'node:crypto';
import { WebClient } from '@slack/web-api';
import { redis } from '@/lib/upstash/upstash';
import { markdownBlock, plainBlocks, withMarkdown } from '@/lib/slack/ai-markdown';
import { isOwnerBotDm, updateBlockMessage } from '@/lib/slack/gengar-bolt';
import type { getPilotConfig, MentionJob } from './intake';

type Pilot = NonNullable<ReturnType<typeof getPilotConfig>>;
export const sendAction = 'bob_agent_confirm_reply';
export const skipAction = 'bob_agent_skip_reply';
const ttl = 86400;
const prefix = 'gengar:bob-agent:confirm:v1:';
type Preview = { user: string; team: string; channel: string; threadTs: string; reply: string };

export async function preparePreview(pilot: Pilot, job: MentionJob, reply: string) {
  const preview: Preview = { user: pilot.user, team: pilot.team, channel: job.channel, threadTs: job.threadTs, reply };
  const id = createHash('sha256').update(JSON.stringify([job.id, preview])).digest('hex');
  await redis.set(prefix + id, preview, { ex: ttl, nx: true });
  return [
    { type: 'context', elements: [{ type: 'plain_text', text: '只发送回复草稿，不含依据。24 小时内有效。' }] },
    { type: 'actions', elements: [
      { type: 'button', action_id: sendAction, value: id, style: 'primary',
        text: { type: 'plain_text', text: '以 Bob 身份回复原 thread' } },
      { type: 'button', action_id: skipAction, value: id, text: { type: 'plain_text', text: '不发送' } },
    ] },
  ];
}

export function validClick(payload: any, pilot: Pilot) {
  return pilot.shadow && process.env.BOB_AGENT_CONFIRM === '1' && !!pilot.botUser &&
    payload.type === 'block_actions' && payload.team?.id === pilot.team && payload.user?.id === pilot.user &&
    payload.container?.type === 'message' && /^D[A-Z0-9]+$/.test(payload.channel?.id ?? '') &&
    payload.container.channel_id === payload.channel.id && payload.message?.user === pilot.botUser &&
    payload.message.ts === payload.container.message_ts && /^\d+\.\d{6}$/.test(payload.message.ts) &&
    payload.actions?.length === 1 && [sendAction, skipAction].includes(payload.actions[0].action_id) &&
    /^[a-f0-9]{64}$/.test(payload.actions[0].value ?? '');
}

async function publish(preview: Preview) {
  const token = process.env.SLACK_USER_TOKEN;
  if (!token) return '未发送，缺少 Slack 用户授权。';
  const client = new WebClient(token, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 10000 });
  const identity = await client.auth.test();
  if (identity.bot_id || identity.user_id !== preview.user || identity.team_id !== preview.team) {
    return '未发送，Slack 账号与配置不符。';
  }
  const { channel, threadTs, reply } = preview;
  const source = await client.conversations.replies({ channel, ts: threadTs, inclusive: true, limit: 1 });
  if (source.messages?.[0]?.ts !== threadTs) return '未发送，原 thread 已不可用。';
  try {
    const result = await withMarkdown(rich => client.chat.postMessage({
      channel, thread_ts: threadTs, reply_broadcast: false, unfurl_links: false, unfurl_media: false,
      text: reply.replace(/<(?=[@#!])/g, '&lt;'), mrkdwn: false,
      blocks: rich ? [markdownBlock(reply)] : plainBlocks(reply),
    }));
    if (result.ok && result.ts) return '已用 Bob 账号回复原 thread。';
  } catch (error) {
    if ((error as any)?.data?.ok === false) return 'Slack 拒绝发送，请手动跟进。';
  }
  return '发送结果未知，请先查看原 thread，避免重复回复。';
}

export async function handleClick(payload: any, pilot: Pilot) {
  if (!validClick(payload, pilot)) return;
  const dm = payload.channel.id;
  if (!await isOwnerBotDm(pilot.user, dm)) return;
  const action = payload.actions[0];
  const key = prefix + action.value;
  const preview = await redis.get<Preview>(key);
  if (preview && (preview.user !== pilot.user || preview.team !== pilot.team)) return;
  let status = '草稿已过期，未执行本次操作。';
  if (preview) {
    // One decision across double clicks, concurrent workers, and Slack retries.
    if (!await redis.set(key + ':decided', action.action_id, { nx: true, ex: ttl * 2 })) return;
    status = action.action_id === skipAction ? '已跳过，未发送。' :
      await publish(preview).catch(() => '未发送，无法验证账号或读取原 thread。');
  }
  const blocks = payload.message.blocks.filter((block: any) => block.type !== 'actions');
  blocks.pop(); // Drop the expiration hint directly before the buttons.
  blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: status }] });
  await updateBlockMessage(dm, payload.message.ts, blocks, payload.message.text);
}
