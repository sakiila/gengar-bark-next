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
  preparing: '正在核对 PR 版本，确认卡会发给你。',
  queued: '已接单，等 Mac 提交 Approve。',
  submitting: '正在提交 Approve。',
  approved: '已提交 Approve。',
  changed: 'PR 版本已更新，请重新发起审核。',
  unavailable: '暂时无法读取 PR。请检查 GitHub 登录、仓库权限或网络。',
  cannotApprove: '这个 PR 当前无法用你的账号 Approve，请在 GitHub 查看。',
  unknown: '暂时无法确认提交结果，请在 GitHub 查看审核记录。',
  expired: '这次确认已过期，请重新发起审核。',
  duplicate: '这个 PR 版本已经提交过确认。请查看 GitHub 审核记录。',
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
