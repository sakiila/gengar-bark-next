import { randomUUID } from 'node:crypto';
import { redis } from '@/lib/upstash/upstash';
import type { MentionJob } from './intake';
import type { ApprovalSnapshot } from './approval';
import type { FollowUpKind } from './thread-work';

export interface Draft {
  status: 'draft' | 'ignored' | 'failed';
  findings: string;
  reply: string;
  requesterReply?: string;
  verification?: string;
  requesterEvidence?: string;
  waitFor?: FollowUpKind;
  recheckUnchanged?: boolean;
  approvalSnapshot?: ApprovalSnapshot;
  repairPrUrl?: string;
}

const prefix = 'gengar:bob-agent:v1:';
const ready = prefix + 'ready';
const jobKey = (id: string) => prefix + id;
const retention = 24 * 60 * 60;
const leaseMs = 10 * 60 * 1000;
const acknowledgementGraceMs = 8000;

export async function enqueueMention(job: MentionJob) {
  return (await redis.eval(`
    if redis.call('EXISTS', KEYS[1]) == 0 then
      redis.call('HSET', KEYS[1], 'job', ARGV[1])
      redis.call('EXPIRE', KEYS[1], ARGV[2])
      redis.call('ZADD', KEYS[2], ARGV[3], ARGV[4])
      return 1
    end
    return 0
  `, [jobKey(job.id), ready], [JSON.stringify(job), retention, Date.now() + acknowledgementGraceMs, job.id])) === 1;
}

export async function releaseMention(id: string) {
  await redis.eval(`
    if redis.call('HEXISTS', KEYS[1], 'job') == 1 and redis.call('HEXISTS', KEYS[1], 'lease') == 0 then
      redis.call('ZADD', KEYS[2], 'XX', ARGV[1], ARGV[2])
    end
    return 1
  `, [jobKey(id), ready], [Date.now(), id]);
}

export async function getLeasedMention(id: string, lease: string): Promise<MentionJob | null> {
  const result = await redis.eval<string[], MentionJob | string | null>(`
    if redis.call('HGET', KEYS[1], 'lease') ~= ARGV[1] or
        redis.call('HEXISTS', KEYS[1], 'result') == 1 then return nil end
    return redis.call('HGET', KEYS[1], 'job')
  `, [jobKey(id)], [lease]);
  return typeof result === 'string' ? JSON.parse(result) : result;
}

export async function reserveCard(id: string, lease: string) {
  const now = Date.now();
  return redis.eval<string[], { ts?: string; create?: boolean; recover?: boolean }>(`
    if redis.call('HEXISTS', KEYS[1], 'job') == 0 then return '{}' end
    local ts = redis.call('HGET', KEYS[1], 'cardTs')
    if ts then return cjson.encode({ts = ts}) end
    local deadline = redis.call('HGET', KEYS[1], 'cardDeadline')
    if deadline and tonumber(deadline) > tonumber(ARGV[1]) then return '{}' end
    redis.call('HSET', KEYS[1], 'cardLease', ARGV[2], 'cardDeadline', ARGV[3])
    return cjson.encode({create = true, recover = deadline ~= false})
  `, [jobKey(id)], [String(now), lease, String(now + 20000)]);
}

export async function saveCard(id: string, lease: string, ts: string) {
  const saved = await redis.eval(`
    if redis.call('HGET', KEYS[1], 'cardLease') ~= ARGV[1] then return 0 end
    redis.call('HSET', KEYS[1], 'cardTs', ARGV[2])
    redis.call('HDEL', KEYS[1], 'cardLease', 'cardDeadline')
    return 1
  `, [jobKey(id)], [lease, ts]);
  return saved === 1;
}

export async function claimMention() {
  const now = Date.now();
  const lease = randomUUID();
  const [job, result] = await redis.eval<string[], string[]>(`
    local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 64)
    for _, id in ipairs(ids) do
      local key = ARGV[2] .. id
      local job = redis.call('HGET', key, 'job')
      if not job then
        redis.call('ZREM', KEYS[1], id)
      else
        redis.call('HSET', key, 'lease', ARGV[3])
        redis.call('ZADD', KEYS[1], ARGV[4], id)
        return {job, redis.call('HGET', key, 'result') or ''}
      end
    end
    return {}
  `, [ready], [String(now), prefix, lease, String(now + leaseMs)]);
  if (!job) return null;
  // Upstash can automatically deserialize JSON nested in an EVAL response.
  return { job: (typeof job === 'string' ? JSON.parse(job) : job) as MentionJob,
    result: result ? (typeof result === 'string' ? JSON.parse(result) : result) as Draft : null, lease };
}

export async function storeDraft(id: string, lease: string, draft: Draft) {
  const result = await redis.eval(`
    if redis.call('HGET', KEYS[1], 'lease') ~= ARGV[1] then return {} end
    local job = redis.call('HGET', KEYS[1], 'job')
    if not job or redis.call('HGET', KEYS[1], 'sending') == ARGV[1] then return {} end
    redis.call('HSETNX', KEYS[1], 'result', ARGV[2])
    redis.call('HSET', KEYS[1], 'sending', ARGV[1])
    return {job, redis.call('HGET', KEYS[1], 'result'),
      redis.call('HEXISTS', KEYS[1], 'dmSent'), redis.call('HEXISTS', KEYS[1], 'threadSent')}
  `, [jobKey(id)], [lease, JSON.stringify(draft)]) as [MentionJob | string, Draft | string, number, number] | [];
  if (!result.length) return null;
  const [job, saved, dmSent, threadSent] = result;
  return { job: typeof job === 'string' ? JSON.parse(job) as MentionJob : job,
    draft: typeof saved === 'string' ? JSON.parse(saved) as Draft : saved,
    dmSent: dmSent === 1, threadSent: threadSent === 1 };
}

export async function markPublication(id: string, lease: string, kind: 'dmSent' | 'threadSent') {
  const marked = await redis.eval(`
    if redis.call('HGET', KEYS[1], 'lease') ~= ARGV[1] then return 0 end
    redis.call('HSET', KEYS[1], ARGV[2], '1')
    return 1
  `, [jobKey(id)], [lease, kind]);
  if (marked !== 1) throw new Error('Worker lease changed before publication was recorded');
}

export async function completeMention(id: string, lease: string) {
  await redis.eval(`
    if redis.call('HGET', KEYS[1], 'lease') == ARGV[1] then
      redis.call('HDEL', KEYS[1], 'job', 'result', 'lease', 'sending', 'dmSent', 'threadSent', 'cardTs', 'cardLease', 'cardDeadline')
      redis.call('HSET', KEYS[1], 'done', '1')
      redis.call('ZREM', KEYS[2], ARGV[2])
    end
    return 1
  `, [jobKey(id), ready], [lease, id]);
}
