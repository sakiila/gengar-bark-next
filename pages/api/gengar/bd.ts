import type { NextApiRequest, NextApiResponse } from 'next';
import { createHash, timingSafeEqual } from 'node:crypto';
import { WebClient } from '@slack/web-api';
import { getPilotConfig } from '@/lib/bob-agent/intake';
import { canShareShadowDraft } from '@/lib/slack/gengar-bolt';
import { claim, leased, save, Task } from '@/lib/bob-agent/bd-queue';
import { engineering } from '@/lib/bob-agent/bd-command';

const labels = {
  queued: '已交给 BD Bot，等待分派。',
  active: 'BD Bot 正在处理，已指定你的个人 BD Dev。',
  personal: '你的个人 BD Dev 已接到研发子任务。',
  review: '正在验收，暂时无需操作。',
  blocked: '执行受阻，等待处理。请查看任务详情。',
  executed: '执行完成',
  waiting: '需要你确认',
  done: '任务已完成',
  cancelled: '任务已取消。',
  unclear: '没有识别到明确的研发任务，未派单。请在原串补充「@Gengar 帮我处理一下：研发，具体目标」。',
  failed: '未能确认派单结果，请先在 Multica 核对，避免重复派单。',
};
type State = keyof typeof labels;

function bot() {
  if (!process.env.SLACK_BOT_TOKEN) throw new Error('Slack unavailable');
  return new WebClient(process.env.SLACK_BOT_TOKEN, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true });
}

function safeSummary(value: unknown): string {
  if (typeof value !== 'string' || value.length > 400 ||
      /[<>@\r\n]|password|token|secret|api[_ -]?key|bearer|密钥|密码|凭据|\/Users\/|\/home\/|[\w-]{32,}|\d{10,}|https?:\/\/(?!github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:\s|$))/i.test(value)) return '';
  return value.trim().replace(/&/g, '&amp;');
}

async function notify(task: Task, state: State, summary = '') {
  const base = process.env.GENGAR_BD_ISSUES_URL;
  const link = task.issueId && base && /^https:\/\/[a-z0-9.-]+\/bd\/issues$/.test(base)
    ? `<${base}/${task.issueId}|${task.issue}>` : task.issue;
  const text = (link ? link + ' · ' : '') + labels[state] + (summary ? '\n' + summary : '');
  const client = bot();
  if (task.reply) {
    await client.chat.update({ channel: task.channel, ts: task.reply, text });
  } else {
    const posted = await client.chat.postMessage({ channel: task.channel, thread_ts: task.root,
      text, reply_broadcast: false, unfurl_links: false, unfurl_media: false });
    if (!posted.ts) throw new Error('No message timestamp');
    task.reply = posted.ts;
  }
}

async function investigate(task: Task, team: string) {
  const client = process.env.SLACK_USER_TOKEN ? new WebClient(process.env.SLACK_USER_TOKEN,
    { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true }) : bot();
  if (process.env.SLACK_USER_TOKEN) {
    const auth = await client.auth.test();
    if (auth.user_id !== task.owner || auth.team_id !== team || auth.bot_id) throw new Error('Owner mismatch');
  }
  const page = await client.conversations.replies({ channel: task.channel, ts: task.root,
    latest: task.ts, inclusive: true, limit: 100 });
  const messages = page.messages || [];
  if (messages[0]?.ts !== task.root) throw new Error('Missing thread');
  let source = messages.find(m => m.ts === task.ts);
  if (!source && page.has_more) {
    const exact = await client.conversations.replies({ channel: task.channel, ts: task.root,
      oldest: task.ts, latest: task.ts, inclusive: true, limit: 2 });
    source = exact.messages?.find(m => m.ts === task.ts);
  }
  if (!source || source.edited || source.user !== task.owner || source.bot_id ||
      source.text !== task.text) return null;
  const context = [messages[0], ...messages.slice(1).slice(-10)].filter(m => !m.bot_id && !('subtype' in m))
    .map(m => m.text || '').join('\n');
  if (!engineering(task.text + '\n' + context)) return false;
  // Do not copy other people's private messages to a different workspace.
  const ownerContext = messages.filter(m => !engineering(task.text) && m.ts !== task.ts && m.user === task.owner &&
    !m.bot_id && !('subtype' in m) && !m.edited && m.text && engineering(m.text) && m.ts && m.ts < task.ts)
    .map(m => m.text).slice(-4).join('\n').slice(0, 1800);
  return { ownerContext: /password|secret|api[_ -]?key|token|密码|密钥|xox[baprs]-/i.test(ownerContext)
    ? '' : ownerContext };
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control','no-store');
  const key = process.env.GENGAR_BD_KEY;
  const cfg = getPilotConfig();
  if (req.method !== 'POST' || !key || key.length < 32 || !cfg) return res.status(404).end();
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + key);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return res.status(401).end();
  const { action, id, lease, issue, state } = req.body || {};
  try {
    if (action === 'health') return res.json({ owner: cfg.user, bot: cfg.botUser });
    if (action === 'claim') {
      const task = await claim();
      if (!task) return res.status(204).end();
      if (task.owner !== cfg.user || !await canShareShadowDraft(task.channel, cfg.user)) {
        await save(task, task.lease!, true);
        return res.status(204).end();
      }
      if (!task.issue) {
        const dev = await investigate(task, cfg.team);
        if (!dev) {
          if (dev === false) await notify(task, 'unclear');
          await save(task, task.lease!, true);
          return res.status(204).end();
        }
        return res.json({ ...task, ...dev });
      }
      return res.json(task);
    }
    if (action !== 'report' || typeof id !== 'string' || !/^[CG][A-Z0-9]+-\d{10}\.\d{6}$/.test(id) ||
        typeof lease !== 'string' || typeof state !== 'string' || !Object.hasOwn(labels, state) ||
        (state !== 'failed' && (typeof issue !== 'string' || !/^BD-\d+$/.test(issue)))) return res.status(400).end();
    const task = await leased(id, lease);
    if (!task || task.owner !== cfg.user || (task.issue && task.issue !== issue)) return res.status(409).end();
    // During rollout, older workers cannot distinguish review from a decision.
    if (task.summaryHash && task.state === 'executed' && state === 'waiting' && req.body.summary === undefined) {
      const ok = await save(task, lease, false);
      return res.status(ok ? 200 : 409).json({ ok: !!ok });
    }
    if (state !== 'failed') task.issue = issue;
    const issueId = req.body.issueId;
    const addLink = !task.issueId && typeof issueId === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(issueId);
    if (addLink) task.issueId = issueId;
    const summary = ['done','executed','waiting'].includes(state) ? safeSummary(req.body.summary) : '';
    const digest = createHash('sha256').update(summary).digest('hex');
    // Old workers reported both review and blocked as waiting.
    const next = state === 'waiting' && req.body.summary === undefined ? 'review' : state as State;
    if (task.state !== next || addLink || task.summaryHash !== digest) await notify(task, next, summary);
    task.state = next;
    task.summaryHash = digest;
    const ok = await save(task, lease, ['done','cancelled','failed'].includes(state));
    return res.status(ok ? 200 : 409).json({ ok: !!ok });
  } catch {
    return res.status(503).end();
  }
}
