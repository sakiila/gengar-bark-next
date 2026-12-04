import { redis } from '@/lib/upstash/upstash';
import { postEphemeralMessage, sendHandoffDm } from '@/lib/slack/gengar-bolt';
import type { MentionJob } from './intake';

export const handoffAction = 'bob_agent_handoff';
const keyFor = (id: string) => `gengar:bob-agent:handoff:v1:${id}`;
const retention = 24 * 60 * 60;

interface Handoff {
  id: string;
  channel: string;
  requester: string;
  messageTs: string;
  threadTs: string;
  original: string;
  answer: string;
}

export async function saveHandoff(job: MentionJob, answer: string) {
  if (!job.requester) return;
  const record: Handoff = {
    id: job.id, channel: job.channel, requester: job.requester,
    messageTs: job.messageTs, threadTs: job.threadTs,
    original: job.originalText ?? job.text, answer,
  };
  await redis.eval(`
    if redis.call('EXISTS', KEYS[1]) == 0 then
      redis.call('HSET', KEYS[1], 'channel', ARGV[1], 'requester', ARGV[2], 'record', ARGV[3], 'state', 'ready', 'thread', ARGV[5])
      redis.call('EXPIRE', KEYS[1], ARGV[4])
    end
    return 1
  `, [keyFor(job.id)], [job.channel, job.requester, JSON.stringify(record), retention,
    job.threadTs === job.messageTs ? '' : job.threadTs]);
}

export async function handleHandoff(id: string, channel: string, requester: string, recipient: string) {
  const key = keyFor(id);
  const { state, record, thread } = await redis.eval<string[], { state: string; record?: Handoff; thread?: string }>(`
    if redis.call('HGET', KEYS[1], 'channel') ~= ARGV[1] or
        redis.call('HGET', KEYS[1], 'requester') ~= ARGV[2] then
      return cjson.encode({state = 'missing'})
    end
    local state = redis.call('HGET', KEYS[1], 'state')
    local thread = redis.call('HGET', KEYS[1], 'thread') or ''
    if state == 'ready' then
      redis.call('HSET', KEYS[1], 'state', 'sending')
      return cjson.encode({state = 'claimed', record = cjson.decode(redis.call('HGET', KEYS[1], 'record')), thread = thread})
    end
    return cjson.encode({state = state, thread = thread})
  `, [key], [channel, requester]);

  let feedback = '转人工链接已过期，请直接联系 Bob。';
  if (state === 'claimed' && record) {
    const base = `https://app.slack.com/archives/${channel}/p`;
    const originalUrl = base + record.messageTs.replace('.', '');
    const threadUrl = base + record.threadTs.replace('.', '');
    try {
      const sent = await sendHandoffDm(recipient, originalUrl, threadUrl, record.original, record.answer);
      if (sent) {
        await redis.eval(`
          if redis.call('HGET', KEYS[1], 'state') == 'sending' then
            redis.call('HSET', KEYS[1], 'state', 'sent')
            redis.call('HDEL', KEYS[1], 'record')
          end
          return 1
        `, [key], []);
        feedback = '已转给 Bob';
      } else {
        await redis.hset(key, { state: 'ready' });
        feedback = '暂时无法转发，请稍后再试。';
      }
    } catch {
      // Never repeat a DM when Slack may already have accepted the first send.
      await redis.hset(key, { state: 'unknown' });
      feedback = '暂时无法确认转发结果，请直接联系 Bob。';
    }
  } else if (state === 'sent') {
    feedback = '已转给 Bob';
  } else if (state === 'sending') {
    feedback = '正在转给 Bob';
  } else if (state === 'unknown') {
    feedback = '暂时无法确认转发结果，请直接联系 Bob。';
  }
  await postEphemeralMessage(channel, requester, feedback, undefined, thread || undefined);
}
