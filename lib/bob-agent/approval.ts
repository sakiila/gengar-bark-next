import { createHash, randomUUID } from 'node:crypto';
import { redis } from '@/lib/upstash/upstash';
import { postEphemeralMessage } from '@/lib/slack/gengar-bolt';

export const approvalAction = 'bob_agent_prepare_approval';
export const confirmApprovalAction = 'bob_agent_confirm_approval';
export const oneClickApprovalAction = 'bob_agent_one_click_approval';
const prefix = 'gengar:bob-agent:approval:v1:';
const pending = prefix + 'pending';
const retention = 86400;
const confirmationMs = 15 * 60 * 1000;
const key = (id: string) => prefix + id;

type State = 'preparing' | 'ready' | 'queued' | 'submitting' | 'approved' | 'changed' | 'unavailable' |
  'cannotApprove' | 'unknown' | 'expired' | 'duplicate';
type Phase = 'prepare' | 'submit' | 'check';
export interface Approval {
  id: string;
  nonce: string;
  user: string;
  channel: string;
  threadTs: string;
  repo: string;
  pr: string;
  state: State;
  login?: string;
  head?: string;
  expires?: number;
}

export function parsePr(value: string) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*)\/pull\/([1-9]\d{0,9})\/files$/.exec(value);
  return match ? { repo: match[1], pr: match[2] } : null;
}

export interface ApprovalSnapshot { url: string; head: string; login: string }

export function isApprovalSnapshot(value: any): value is ApprovalSnapshot {
  return typeof value?.url === 'string' && !!parsePr(value.url) &&
    typeof value.head === 'string' && /^[a-f0-9]{40}$/.test(value.head) &&
    typeof value.login === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/.test(value.login);
}

export async function queueOneClickApproval(user: string, channel: string, threadTs: string, cardTs: string, snapshot: ApprovalSnapshot) {
  const id = createHash('sha256').update(`${channel}:${cardTs}`).digest('hex');
  const target = parsePr(snapshot.url);
  if (!target) throw new Error('Invalid approval target');
  const now = Date.now();
  const record: Approval = { id, nonce: randomUUID(), user, channel, threadTs, ...target,
    head: snapshot.head, login: snapshot.login, state: 'queued', expires: now + confirmationMs };
  const revision = `${prefix}revision:${target.repo.toLowerCase()}:${target.pr}:${snapshot.head}:${snapshot.login}`;
  return redis.eval<string[], Approval>(`
    local raw = redis.call('HGET', KEYS[1], 'data')
    if raw then return raw end
    local item = cjson.decode(ARGV[2])
    if redis.call('SET', KEYS[3], item.id, 'NX', 'EX', ARGV[3]) then
      redis.call('ZADD', KEYS[2], ARGV[1], item.id)
    else
      item.state = 'duplicate'
    end
    raw = cjson.encode(item)
    redis.call('HSET', KEYS[1], 'data', raw)
    redis.call('EXPIRE', KEYS[1], ARGV[3])
    return raw
  `, [key(id), pending, revision], [String(now), JSON.stringify(record), String(retention)]);
}

export async function confirmApproval(id: string, nonce: string, user: string, channel: string) {
  const now = Date.now();
  return redis.eval<string[], Approval | null>(`
    local raw = redis.call('HGET', KEYS[1], 'data')
    if not raw then return nil end
    local item = cjson.decode(raw)
    if item.nonce ~= ARGV[1] or item.user ~= ARGV[2] or item.channel ~= ARGV[3] then return nil end
    if item.state ~= 'ready' then return raw end
    if item.expires <= tonumber(ARGV[4]) then return nil end
    local revision = ARGV[6] .. string.lower(item.repo) .. ':' .. item.pr .. ':' .. item.head .. ':' .. string.lower(item.login)
    if redis.call('SET', revision, item.id, 'NX', 'EX', ARGV[7]) then
      item.state = 'queued'
      item.expires = tonumber(ARGV[5])
      redis.call('ZADD', KEYS[2], ARGV[4], item.id)
    else
      item.state = 'duplicate'
    end
    raw = cjson.encode(item)
    redis.call('HSET', KEYS[1], 'data', raw)
    return raw
  `, [key(id), pending], [nonce, user, channel, String(now), String(now + confirmationMs), prefix + 'revision:', String(retention)]);
}

export async function claimApproval(user: string, channel: string, login: string) {
  const now = Date.now();
  const lease = randomUUID();
  return redis.eval<string[], { item: Approval; phase: Phase; lease: string } | null>(`
    local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 16)
    for _, id in ipairs(ids) do
      local entry = ARGV[2] .. id
      local raw = redis.call('HGET', entry, 'data')
      if not raw then
        redis.call('ZREM', KEYS[1], id)
      else
        local item = cjson.decode(raw)
        if item.user == ARGV[3] and item.channel == ARGV[4] then
          local phase
          if item.state == 'preparing' then phase = 'prepare' end
          if item.state == 'queued' and item.login == ARGV[5] then
            phase = 'submit'
            item.state = 'submitting'
          elseif item.state == 'submitting' and item.login == ARGV[5] then
            phase = 'check'
          end
          if phase then
            redis.call('HSET', entry, 'data', cjson.encode(item), 'lease', ARGV[6], 'phase', phase, 'claimLogin', ARGV[5])
            redis.call('ZADD', KEYS[1], ARGV[7], id)
            return cjson.encode({item = item, lease = ARGV[6], phase = phase})
          end
        end
      end
    end
    return nil
  `, [pending], [String(now), prefix, user, channel, login, lease, String(now + 90000)]);
}

const terminalStates = new Set<State>(['approved', 'changed', 'unavailable', 'cannotApprove', 'unknown', 'expired']);

export function isApprovalResult(value: any) {
  if (value?.state === 'ready') {
    return typeof value.login === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/.test(value.login) &&
      typeof value.head === 'string' && /^[a-f0-9]{40}$/.test(value.head);
  }
  return terminalStates.has(value?.state);
}

export async function finishApproval(id: string, lease: string, user: string, channel: string,
  result: { state: State; login?: string; head?: string }) {
  return redis.eval<string[], Approval | null>(`
    if redis.call('HGET', KEYS[1], 'lease') ~= ARGV[1] then return nil end
    local raw = redis.call('HGET', KEYS[1], 'data')
    if not raw then return nil end
    local item = cjson.decode(raw)
    if item.user ~= ARGV[2] or item.channel ~= ARGV[3] then return nil end
    local result = cjson.decode(ARGV[4])
    local phase = redis.call('HGET', KEYS[1], 'phase')
    if result.state == 'ready' then
      if phase ~= 'prepare' or result.login ~= redis.call('HGET', KEYS[1], 'claimLogin') then return nil end
      item.login, item.head, item.expires = result.login, result.head, tonumber(ARGV[5])
    elseif phase == 'prepare' and result.state == 'unavailable' then
      item.expires = tonumber(ARGV[6])
    elseif phase == 'prepare' and result.state ~= 'unavailable' and result.state ~= 'cannotApprove' then
      return nil
    end
    item.state = result.state
    raw = cjson.encode(item)
    redis.call('HSET', KEYS[1], 'data', raw)
    redis.call('HDEL', KEYS[1], 'lease', 'phase', 'claimLogin')
    redis.call('ZREM', KEYS[2], item.id)
    return raw
  `, [key(id), pending], [lease, user, channel, JSON.stringify(result), String(Date.now() + confirmationMs),
    String(Date.now() + 15000)]);
}

const feedback: Record<Exclude<State, 'ready'>, string> = {
  preparing: '我先看下 PR 版本。',
  queued: '收到，我来 A。',
  submitting: '我在提交，等一下。',
  approved: 'A 了。',
  changed: 'PR 有更新，再 @我看一下吧。',
  unavailable: '我这边打不开 PR，先看下 GitHub 权限或网络。',
  cannotApprove: '这个 PR 我现在 A 不了，去 GitHub 看一下。',
  unknown: '还不确定有没有 A 上，去 GitHub 看下审核记录。',
  expired: '这次过期了，再 @我一下吧。',
  duplicate: '这版已经点过 A 了，去 GitHub 看下审核记录。',
};

export async function sendApprovalFeedback(item: Approval) {
  if (item.state !== 'ready') {
    await postEphemeralMessage(item.channel, item.user, feedback[item.state], undefined, item.threadTs);
    return;
  }
  const text = `用 @${item.login} 批准 ${item.repo} #${item.pr}？\n版本 ${item.head?.slice(0, 12)}，确认后会提交 Approve。`;
  await postEphemeralMessage(item.channel, item.user, text, [
    { type: 'section', text: { type: 'plain_text', text } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `<https://github.com/${item.repo}/pull/${item.pr}/files|查看 PR 改动>` }] },
    { type: 'actions', elements: [
      { type: 'button', text: { type: 'plain_text', text: '确认 Approve' }, action_id: confirmApprovalAction,
        value: `${item.id}:${item.nonce}` },
    ] },
  ], item.threadTs);
}
