import { createHash } from 'node:crypto';
import { redis } from '@/lib/upstash/upstash';
import { openView, postEphemeralMessage } from '@/lib/slack/gengar-bolt';
import type { MentionJob } from './intake';

const prefix = 'gengar:bob-agent:feedback:v1:';
const inviteLifetimeSeconds = 7 * 24 * 60 * 60;
export const feedbackAction = /^bob_agent_feedback_([1-5])$/;
export const feedbackReasonCallback = 'bob_agent_feedback_reason';
const reasonOptions = [
  ['wrong_target', '查错对象'],
  ['not_enough_evidence', '证据不够'],
  ['tone', '语气不像 Bob'],
  ['other', '其他'],
] as const;
const prompt = '这条回复帮到你了吗？';
const labels = ['1 没帮到', '2', '3', '4', '5 很有用'];

export function shouldInviteFeedback(channel: string, threadTs: string, percent: number) {
  if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return false;
  const bucket = createHash('sha256').update(`${channel}:${threadTs}`).digest().readUInt32BE() / 0x100000000;
  return bucket < percent / 100;
}

export async function inviteFeedback(job: MentionJob, replyTs: string, answer: string,
  percent = Number(process.env.BOB_AGENT_FEEDBACK_PERCENT ?? 0)) {
  const { channel, threadTs, messageTs, requester } = job;
  if (!requester || !shouldInviteFeedback(channel, threadTs, percent)) return;
  const id = createHash('sha256').update(`${channel}:${replyTs}:${requester}`).digest('hex');
  const record = {
    jobId: job.id, channel, threadTs, messageTs, replyTs, requester,
    threadUrl: `https://app.slack.com/archives/${channel}/p${threadTs.replace('.', '')}`,
    original: job.originalText ?? job.text,
    answer,
  };
  const reserved = await redis.eval(`
    if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
    redis.call('HSET', KEYS[1], 'record', ARGV[1], 'requester', ARGV[2], 'channel', ARGV[3], 'threadTs', ARGV[4])
    redis.call('EXPIRE', KEYS[1], ARGV[5])
    return 1
  `, [prefix + id], [JSON.stringify(record), requester, channel, threadTs, inviteLifetimeSeconds]);
  if (reserved !== 1) return;

  await postEphemeralMessage(channel, requester, prompt, [
    { type: 'section', text: { type: 'plain_text', text: prompt } },
    { type: 'actions', elements: labels.map((label, index) => ({
      type: 'button', text: { type: 'plain_text', text: label },
      action_id: `bob_agent_feedback_${index + 1}`, value: id,
    })) },
  ], threadTs);
}

export async function saveFeedback(id: string, channel: string, user: string, score: number) {
  const now = Date.now();
  return redis.eval<string[], { threadTs?: string; first?: boolean; score?: number }>(`
    if redis.call('HGET', KEYS[1], 'requester') ~= ARGV[1] or
        redis.call('HGET', KEYS[1], 'channel') ~= ARGV[2] then return '{}' end
    local first = redis.call('HSETNX', KEYS[1], 'score', ARGV[3]) == 1
    if first then
      redis.call('HSET', KEYS[1], 'rater', ARGV[1], 'ratedAt', ARGV[4])
      redis.call('PERSIST', KEYS[1])
      redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
    end
    return cjson.encode({ threadTs = redis.call('HGET', KEYS[1], 'threadTs'), first = first,
      score = tonumber(redis.call('HGET', KEYS[1], 'score')) })
  `, [prefix + id, prefix + 'rated'], [user, channel, String(score), String(now), id]);
}

export async function openFeedbackReason(triggerId: string, id: string) {
  await openView(triggerId, {
    type: 'modal', callback_id: feedbackReasonCallback, private_metadata: id,
    title: { type: 'plain_text', text: '哪里没答到？' },
    close: { type: 'plain_text', text: '跳过' },
    submit: { type: 'plain_text', text: '提交' },
    blocks: [
      { type: 'input', block_id: 'reason', optional: true, label: { type: 'plain_text', text: '选一个原因' },
        element: { type: 'static_select', action_id: 'choice', options: reasonOptions.map(([value, text]) =>
          ({ value, text: { type: 'plain_text', text } })) } },
      { type: 'input', block_id: 'detail', optional: true, label: { type: 'plain_text', text: '补充一句' },
        element: { type: 'plain_text_input', action_id: 'note', multiline: true, max_length: 400 } },
    ],
  });
}

export async function saveFeedbackReason(id: string, channel: string, voter: string, reason: unknown, note: unknown) {
  const selected = reasonOptions.find(([value]) => value === reason)?.[0];
  const detail = typeof note === 'string' ? note.trim().slice(0, 400) : '';
  if (!selected && !detail) return;
  await redis.eval(`
    local score = tonumber(redis.call('HGET', KEYS[1], 'score'))
    if score and score <= 2 and redis.call('HGET', KEYS[1], 'rater') == ARGV[1] and
        redis.call('HGET', KEYS[1], 'channel') == ARGV[2] then
      redis.call('HSETNX', KEYS[1], 'reason', ARGV[3])
    end
    return 1
  `, [prefix + id], [voter, channel, JSON.stringify({ reason: selected, note: detail })]);
}

export async function acknowledgeFeedback(channel: string, user: string, threadTs: string,
  responseUrl: unknown, message: string) {
  await postEphemeralMessage(channel, user, message, undefined, threadTs);
  if (typeof responseUrl === 'string') {
    try {
      const url = new URL(responseUrl);
      if (url.origin === 'https://hooks.slack.com' && url.pathname.startsWith('/actions/') && !url.username && !url.password) {
        await fetch(url, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ delete_original: true }),
        });
      }
    } catch { /* The interaction webhook can expire. */ }
  }
}
