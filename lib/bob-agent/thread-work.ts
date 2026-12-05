import { redis } from '@/lib/upstash/upstash';
import { acknowledgeMention, getThreadReplies } from '@/lib/slack/gengar-bolt';
import { enqueueMention, releaseMention } from './queue';
import type { MentionJob } from './intake';

export const followUpKinds = ['booking_request_id', 'appointment_id', 'order_id', 'cs_ticket', 'pr_url', 'request_id', 'repro_details'] as const;
export const recheckAction = 'bob_agent_recheck';
export type FollowUpKind = typeof followUpKinds[number];
const ttl = 24 * 60 * 60;
const prefix = 'gengar:bob-agent:thread:v1:';
const pendingKey = (channel: string, thread: string, user: string) => `${prefix}pending:${channel}:${thread}:${user}`;
const answerKey = (channel: string, reply: string) => `${prefix}answer:${channel}:${reply}`;
export const validTs = (value: unknown): value is string => typeof value === 'string' && /^\d+\.\d+$/.test(value);
export const validUser = (value: unknown): value is string => typeof value === 'string' && /^[UW][A-Z0-9]+$/.test(value);
const digits = (ts: string) => ts.replace('.', '');

export function matchesFollowUp(kind: FollowUpKind, input: string) {
  const value = input.trim();
  switch (kind) {
    case 'booking_request_id':
      return /^(?:booking[ _-]*request(?:[ _-]*id)?[\s:：#]*)?\d{4,}$/i.test(value);
    case 'appointment_id':
      return /^(?:(?:appt|appointment|预约)(?:[ _-]*id)?[\s:：#]*)?\d{4,}$/i.test(value);
    case 'order_id':
      return /^(?:(?:order|订单)(?:[ _-]*id)?[\s:：#]*)?\d{4,}$/i.test(value);
    case 'cs_ticket':
      return /\bCS-[1-9]\d*\b/i.test(value);
    case 'pr_url':
      return /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?=[/?#\s>|)]|$)/i.test(value);
    case 'request_id':
      return /(?:\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|^(?:trace|request)[\s_-]*id[\s:：]+[a-z0-9-]{8,}$)/i.test(value);
    case 'repro_details':
      return value.length >= 12 && /步骤|点击|打开|打开后|请求|报错|日志|\b(?:error|trace|curl|http|when|then)\b/i.test(value);
  }
}

export async function queueAndReact(job: MentionJob) {
  if (!await enqueueMention(job)) return false;
  await reactForJob(job);
  return true;
}

export async function reactForJob(job: MentionJob) {
  try { await acknowledgeMention(job.channel, job.messageTs); }
  catch { console.warn('[bob-agent] Could not acknowledge request'); }
  finally { await releaseMention(job.id).catch(() => console.warn('[bob-agent] Could not release queued request')); }
}

type Answer = { job: MentionJob; replyTs: string; answer: string; waitFor?: FollowUpKind };

export async function rememberThreadAnswer(job: MentionJob, replyTs: string, answer: string, waitFor?: FollowUpKind) {
  if (!job.requester) return;
  const payload = { job, replyTs, answer, waitFor };
  await redis.eval(`
    redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
    local prior = redis.call('GET', KEYS[2])
    if not prior or tonumber(cjson.decode(prior).replyTs) <= tonumber(ARGV[4]) then
      if ARGV[3] == 'yes' then redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
      else redis.call('DEL', KEYS[2]) end
    end
    return 1
  `, [answerKey(job.channel, replyTs), pendingKey(job.channel, job.threadTs, job.requester)],
  [JSON.stringify(payload), ttl, waitFor ? 'yes' : 'no', replyTs]);
}

export async function queueFollowUp(channel: string, event: any) {
  if (event?.type !== 'message' || event.channel_type !== 'group' || event.subtype || event.bot_id ||
      event.app_id || event.hidden || event.bot_profile ||
      !validUser(event.user) || !validTs(event.ts) || !validTs(event.thread_ts) || typeof event.text !== 'string') return null;
  const key = pendingKey(channel, event.thread_ts, event.user);
  const prior = await redis.get<Answer>(key);
  if (!prior?.waitFor || prior.job.requester !== event.user || prior.job.threadTs !== event.thread_ts ||
      Number(event.ts) <= Number(prior.replyTs) || !matchesFollowUp(prior.waitFor, event.text)) return null;
  const job: MentionJob = {
    ...prior.job,
    id: `EvFollow${channel}M${digits(prior.replyTs)}`,
    messageTs: event.ts,
    text: `${prior.job.text.slice(0, 2800)}\n提问人补充：${event.text.slice(0, 1100)}`,
    originalText: event.text.slice(0, 40000),
    recheck: undefined,
  };
  const queued = await enqueueMention(job);
  await redis.eval(`
    local prior = redis.call('GET', KEYS[1])
    if prior and cjson.decode(prior).replyTs == ARGV[1] then redis.call('DEL', KEYS[1]) end
    return 1
  `, [key], [prior.replyTs]);
  return queued ? job : null;
}

export async function queueRecheck(channel: string, replyTs: string, user: string, threadTs: string) {
  const prior = await redis.get<Answer>(answerKey(channel, replyTs));
  if (!prior || prior.job.channel !== channel || prior.job.threadTs !== threadTs) return 'expired';
  if (prior.job.requester !== user) return 'forbidden';
  const thread = await getThreadReplies(channel, prior.job.threadTs);
  if (!Array.isArray(thread)) throw new Error('Could not read thread for recheck');
  const latestHuman = thread.filter(item => validUser(item.user) && !item.bot_id && validTs(item.ts)).at(-1)?.ts;
  const job: MentionJob = {
    ...prior.job,
    id: `EvRecheck${channel}M${digits(replyTs)}T${digits(latestHuman ?? replyTs)}`,
    messageTs: replyTs,
    recheck: { replyTs, previousAnswer: prior.answer },
  };
  if (!await enqueueMention(job)) return 'duplicate';
  await releaseMention(job.id);
  return 'queued';
}
