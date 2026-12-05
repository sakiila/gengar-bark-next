import { redis } from '@/lib/upstash/upstash';
import { getThreadMessage, postEphemeralMessage, sendHandoffDm } from '@/lib/slack/gengar-bolt';
import type { MentionJob } from './intake';
import { addHomeItem } from './home';

export const handoffAction = 'bob_agent_handoff';
export const threadHandoffAction = 'bob_agent_thread_handoff';
export const pilotHandoffAction = 'bob_agent_pilot_handoff';
export const answerBlockId = 'bob_agent_answer';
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
      redis.call('HSET', KEYS[1], 'channel', ARGV[1], 'requester', ARGV[2], 'record', ARGV[3], 'state', 'ready', 'thread', ARGV[5], 'mode', 'thread')
      redis.call('EXPIRE', KEYS[1], ARGV[4])
    end
    return 1
  `, [keyFor(job.id)], [job.channel, job.requester, JSON.stringify(record), retention,
    job.threadTs]);
}

export interface ThreadHandoff { messageTs: string; threadTs: string; answer: string; replyTs?: string }

export async function handleHandoff(id: string, channel: string, requester: string, recipient: string, source?: ThreadHandoff) {
  const key = keyFor(id);
  const { state, record, thread } = await redis.eval<string[], { state: string; record?: Handoff; thread?: string }>(`
    if ARGV[3] ~= '' and redis.call('EXISTS', KEYS[1]) == 0 then
      redis.call('HSET', KEYS[1], 'channel', ARGV[1], 'mode', 'thread', 'state', 'sending', 'thread', ARGV[3])
      redis.call('EXPIRE', KEYS[1], ARGV[4])
      return cjson.encode({state = 'restore', thread = ARGV[3]})
    end
    local mode = redis.call('HGET', KEYS[1], 'mode')
    if redis.call('HGET', KEYS[1], 'channel') ~= ARGV[1] or
        (mode == 'thread' and ARGV[3] == '') or
        (mode ~= 'thread' and (ARGV[3] ~= '' or redis.call('HGET', KEYS[1], 'requester') ~= ARGV[2])) then
      return cjson.encode({state = 'missing'})
    end
    local state = redis.call('HGET', KEYS[1], 'state')
    local thread = redis.call('HGET', KEYS[1], 'thread') or ''
    if state == 'ready' then
      redis.call('HSET', KEYS[1], 'state', 'sending')
      local record = redis.call('HGET', KEYS[1], 'record')
      if not record then return cjson.encode({state = 'restore', thread = thread}) end
      return cjson.encode({state = 'claimed', record = cjson.decode(record), thread = thread})
    end
    return cjson.encode({state = state, thread = thread})
  `, [key], [channel, requester, source?.threadTs ?? '', String(retention)]);

  const feedbackThread = thread || source?.threadTs;
  let feedback = '转人工链接已过期，请直接联系 Bob。';
  const item = state === 'claimed' ? record : state === 'restore' ? source : undefined;
  if (item) {
    let original = record?.original;
    if (original === undefined) {
      original = await getThreadMessage(channel, item.threadTs, item.messageTs).catch(() => undefined);
      if (!original) {
        await redis.hset(key, { state: 'ready' });
        if (feedbackThread) {
          await postEphemeralMessage(channel, requester, '暂时无法读取原消息，请直接联系 Bob。', undefined, feedbackThread);
        }
        return;
      }
    }
    const base = `https://app.slack.com/archives/${channel}/p`;
    const originalUrl = base + item.messageTs.replace('.', '');
    const threadUrl = base + item.threadTs.replace('.', '');
    try {
      const sent = await sendHandoffDm(recipient, originalUrl, threadUrl, original.slice(0, 40000), item.answer);
      if (sent) {
        await redis.eval(`
          if redis.call('HGET', KEYS[1], 'state') == 'sending' then
            redis.call('HSET', KEYS[1], 'state', 'sent')
            redis.call('HDEL', KEYS[1], 'record')
            if redis.call('HGET', KEYS[1], 'mode') == 'thread' then redis.call('PERSIST', KEYS[1]) end
          end
          return 1
        `, [key], []);
        await addHomeItem(recipient, channel, 'handoff', item.threadTs, source?.answer ?? item.answer, source?.replyTs).catch(() => {});
        feedback = '已转给 Bob';
      } else {
        await redis.hset(key, { state: 'ready' });
        feedback = '暂时无法转发，请稍后再试。';
      }
    } catch {
      // Never repeat a DM when Slack may already have accepted the first send.
      await redis.eval(`
        if redis.call('HGET', KEYS[1], 'state') == 'sending' then
          redis.call('HSET', KEYS[1], 'state', 'unknown')
          if redis.call('HGET', KEYS[1], 'mode') == 'thread' then
            redis.call('HDEL', KEYS[1], 'record')
            redis.call('PERSIST', KEYS[1])
          end
        end
        return 1
      `, [key], []);
      feedback = '暂时无法确认转发结果，请直接联系 Bob。';
    }
  } else if (state === 'sent') {
    feedback = '已转给 Bob';
  } else if (state === 'sending') {
    feedback = '正在转给 Bob';
  } else if (state === 'unknown') {
    feedback = '暂时无法确认转发结果，请直接联系 Bob。';
  }
  if (feedbackThread) await postEphemeralMessage(channel, requester, feedback, undefined, feedbackThread);
}
