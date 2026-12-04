import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { getPilotConfig } from '@/lib/bob-agent/intake';
import { handoffAction, saveHandoff } from '@/lib/bob-agent/handoff';
import { claimMention, completeMention, storeDraft, type Draft } from '@/lib/bob-agent/queue';
import { getThreadReplies, postEphemeralMessage, sendInvestigationDm } from '@/lib/slack/gengar-bolt';

export const config = { api: { bodyParser: { sizeLimit: '16kb' } } };

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function isDraft(value: any): value is Draft {
  return value && ['draft', 'ignored', 'failed'].includes(value.status) &&
    typeof value.findings === 'string' && value.findings.length <= 2800 &&
    typeof value.reply === 'string' && value.reply.length <= 2800 &&
    (value.requesterReply === undefined || (typeof value.requesterReply === 'string' && value.requesterReply.length <= 1500)) &&
    (value.status !== 'draft' || (value.findings.trim() && value.reply.trim()));
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store');
  const pilot = getPilotConfig();
  if (!pilot) return res.status(404).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  if (!timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${pilot.token}`))) {
    return res.status(401).end();
  }

  try {
    if (req.body?.action === 'claim') {
      const next = await claimMention();
      if (!next) return res.status(204).end();
      if (next.job.channel !== pilot.channel) return res.status(409).end();
      const messages = next.result ? null : await getThreadReplies(next.job.channel, next.job.threadTs);
      const thread = Array.isArray(messages) ? messages.slice(0, 24).map((message) => ({
        author: message.user,
        text: message.text?.slice(0, 1500),
      })) : null;
      const { originalText: _originalText, ...job } = next.job;
      return res.status(200).json({ ...next, job, thread });
    }

    const { action, id, lease, draft } = req.body ?? {};
    if (action !== 'finish' || typeof id !== 'string' || !/^Ev[A-Z0-9]+$/i.test(id) ||
        typeof lease !== 'string' || !/^[a-f0-9-]{36}$/.test(lease) || !isDraft(draft)) {
      return res.status(400).end();
    }
    const saved = await storeDraft(id, lease, draft);
    if (!saved || saved.job.channel !== pilot.channel) return res.status(409).end();
    if (saved.draft.status !== 'ignored') {
      const sourceUrl = `https://app.slack.com/archives/${pilot.channel}/p${saved.job.messageTs.replace('.', '')}`;
      const sections = saved.draft.status === 'failed'
        ? ['本次调查未完成。请查看原消息后手动跟进。']
        : [`调查结论\n${saved.draft.findings}`, `回复草稿\n${saved.draft.reply}`];
      await sendInvestigationDm(pilot.user, sourceUrl, sections);
      if (saved.job.requester && saved.draft.status === 'draft' && saved.draft.requesterReply?.trim()) {
        const threadTs = saved.job.threadTs === saved.job.messageTs ? undefined : saved.job.threadTs;
        try {
          await saveHandoff(saved.job, saved.draft.requesterReply);
          await postEphemeralMessage(pilot.channel, saved.job.requester, saved.draft.requesterReply, [
            { type: 'section', text: { type: 'plain_text', text: saved.draft.requesterReply } },
            { type: 'actions', elements: [
              { type: 'button', text: { type: 'plain_text', text: '转人工' }, action_id: handoffAction, value: id },
            ] },
            { type: 'context', elements: [{ type: 'mrkdwn', text: `<${sourceUrl}|查看原提及>` }] },
          ], threadTs);
        } catch {
          // Slack only shows ephemeral messages to active users. The owner already has the draft.
          console.warn('[bob-agent] Requester could not receive the ephemeral reply');
        }
      }
    }
    await completeMention(id, lease);
    return res.status(204).end();
  } catch {
    console.error('[bob-agent] Worker request failed', { action: req.body?.action === 'finish' ? 'finish' : 'claim' });
    return res.status(503).end();
  }
}
