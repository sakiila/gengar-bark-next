import { redis } from '@/lib/upstash/upstash';
import { getThreadMessage, publishView } from '@/lib/slack/gengar-bolt';
import { formatCardAnswer } from './card';

const prefix = 'gengar:bob-agent:home:v1:';
export const homeDoneAction = 'bob_agent_home_done';
export const homeRefreshAction = 'bob_agent_home_refresh';
export const pilotExtras = () => process.env.BOB_AGENT_PILOT_EXTRAS === '1';
type Kind = 'handoff' | 'pr_review' | 'cs_ticket';
type HomeItem = { id: string; label: string; threadTs: string; time: number; replyTs?: string; message?: string };
const feedbackLabels: Record<string, string> = {
  wrong_target: '查错对象', not_enough_evidence: '证据不够', tone: '语气不像 Bob', other: '其他',
};

export function getHomeAccess(team: unknown, visitor: unknown) {
  const { BOB_AGENT_TEAM_ID, BOB_AGENT_USER_ID: owner, BOB_AGENT_CHANNEL_ID: channel } = process.env;
  return BOB_AGENT_TEAM_ID && owner && channel && team === BOB_AGENT_TEAM_ID && visitor === owner
    ? { owner, channel }
    : null;
}

export async function publishGengarHome(team: unknown, visitor: string) {
  const access = getHomeAccess(team, visitor);
  if (access) return publishPilotHome(access.owner, access.channel);
  await publishView(visitor, {
    type: 'home',
    blocks: [{ type: 'section', text: { type: 'plain_text', text: '这个页面只对 Bob 开放。' } }],
  });
}

export async function addHomeItem(owner: string, channel: string, kind: Kind, threadTs: string, source: string, replyTs?: string) {
  if (!pilotExtras()) return;
  const id = `${kind}:${replyTs ?? threadTs}`;
  const now = Date.now();
  const key = `${prefix}${owner}:${channel}`;
  const pr = source.match(/https:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/pull\/([1-9]\d*)/i);
  const cs = source.match(/\bCS-[1-9]\d*\b/i)?.[0].toUpperCase();
  const label = kind === 'handoff' ? '转人工' : kind === 'pr_review'
    ? (pr ? `PR 待跟进 · ${pr[1]} #${pr[2]}` : 'PR 待跟进')
    : (cs ? `${cs} 待跟进` : 'CS ticket 待跟进');
  const item: HomeItem = { id, label, threadTs, time: now,
    ...(kind === 'handoff' ? { message: source, replyTs } : {}) };
  await redis.eval(`
    if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then
      redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
      redis.call('ZADD', KEYS[2], ARGV[3], ARGV[1])
    end
    return 1
  `, [key, key + ':open'], [id, JSON.stringify(item), now]);
}

export async function markHomeItemDone(owner: string, channel: string, id: string) {
  const key = `${prefix}${owner}:${channel}`;
  await redis.eval(`
    if ARGV[1]:sub(1, 4) == 'low:' then
      local feedback = ARGV[1]:sub(5)
      if redis.call('HGET', KEYS[4] .. feedback, 'channel') == ARGV[2] then
        redis.call('SADD', KEYS[3], ARGV[1])
      end
    elseif redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then
      redis.call('ZREM', KEYS[2], ARGV[1])
    end
    return 1
  `, [key, key + ':open', key + ':dismissed', 'gengar:bob-agent:feedback:v1:'], [id, channel]);
}

export async function publishPilotHome(owner: string, channel: string) {
  const key = `${prefix}${owner}:${channel}`;
  const rows = await redis.eval<string[], (HomeItem & { reason?: string; note?: string })[]>(`
    local items = {}
    for _, id in ipairs(redis.call('ZREVRANGE', KEYS[2], 0, 14)) do
      local item = redis.call('HGET', KEYS[1], id)
      if item then table.insert(items, cjson.decode(item)) end
    end
    for _, id in ipairs(redis.call('ZREVRANGE', KEYS[4] .. 'rated', 0, 49)) do
      local row = KEYS[4] .. id
      local score = tonumber(redis.call('HGET', row, 'score'))
      if score and score <= 2 and redis.call('HGET', row, 'channel') == ARGV[1] and
          redis.call('SISMEMBER', KEYS[3], 'low:' .. id) == 0 then
        local stored = redis.call('HGET', row, 'reason')
        local detail = stored and cjson.decode(stored) or {}
        table.insert(items, {id='low:' .. id, label='低分反馈 · ' .. score .. '/5', reason=detail.reason, note=detail.note,
          threadTs=redis.call('HGET', row, 'threadTs'), time=tonumber(redis.call('HGET', row, 'ratedAt')) or 0})
      end
    end
    if #items == 0 then return '[]' end
    return cjson.encode(items)
  `, [key, key + ':open', key + ':dismissed', 'gengar:bob-agent:feedback:v1:'], [channel]);
  const items = await Promise.all(rows.sort((a, b) => b.time - a.time).slice(0, 12).map(async item => {
    if (!item.id.startsWith('handoff:') || item.message) return item;
    const message = await getThreadMessage(channel, item.threadTs, item.threadTs).catch(() => undefined);
    return { ...item, message };
  }));
  const blocks: any[] = [
    { type: 'header', text: { type: 'plain_text', text: 'Bob 的待办' } },
    { type: 'section',
      text: { type: 'mrkdwn', text: items.length ? `*${items.length} 项待跟进*` : '现在没有待跟进的事项。' },
      accessory: { type: 'button', text: { type: 'plain_text', text: '刷新' }, action_id: homeRefreshAction },
    },
  ];
  for (const item of items) {
    const url = `https://app.slack.com/archives/${channel}/p${(item.replyTs ?? item.threadTs).replace('.', '')}`
      + (item.replyTs ? `?thread_ts=${item.threadTs}` : '');
    const accessory = { type: 'button', text: { type: 'plain_text', text: '标记完成' }, action_id: homeDoneAction, value: item.id };
    const handoff = item.id.startsWith('handoff:');
    const content = handoff ? item.message?.trim() || '这条消息的内容暂时无法读取。' : `*${item.label}*`;
    const text = content.length <= 3000 ? content : content.slice(0, 2999).replace(/[\uD800-\uDBFF]$/, '') + '…';
    blocks.push({ type: 'divider' });
    if (handoff) {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '*转人工*' }] });
    }
    blocks.push(
      { type: 'section', text: formatCardAnswer(text).text, accessory },
      { type: 'context', elements: [{ type: 'mrkdwn', text: `<${url}|查看原 thread>` }] },
    );
    const detail = [item.reason && feedbackLabels[item.reason], item.note].filter(Boolean).join(' · ');
    if (detail) blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: detail }] });
  }
  await publishView(owner, { type: 'home', blocks });
}
