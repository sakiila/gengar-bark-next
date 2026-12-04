import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { getPilotConfig } from '@/lib/bob-agent/intake';
import { answerBlockId, saveHandoff, threadHandoffAction } from '@/lib/bob-agent/handoff';
import { ensureCard, formatCardAnswer, progressLabels, requestedPrReview, updateProgress, verificationAction, type Progress } from '@/lib/bob-agent/card';
import { claimApproval, finishApproval, isApprovalResult, isApprovalSnapshot, oneClickApprovalAction, sendApprovalFeedback } from '@/lib/bob-agent/approval';
import { claimMention, completeMention, getLeasedMention, markPublication, storeDraft, type Draft } from '@/lib/bob-agent/queue';
import { getThreadReplies, sendInvestigationDm, updateBlockMessage } from '@/lib/slack/gengar-bolt';

export const config = { api: { bodyParser: { sizeLimit: '16kb' } } };

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function isDraft(value: any): value is Draft {
  return value && ['draft', 'ignored', 'failed'].includes(value.status) &&
    typeof value.findings === 'string' && value.findings.length <= 2800 &&
    typeof value.reply === 'string' && value.reply.length <= 2800 &&
    (value.requesterReply === undefined || (typeof value.requesterReply === 'string' && value.requesterReply.length <= 1500)) &&
    (value.verification === undefined || (typeof value.verification === 'string' && value.verification.length <= 500)) &&
    (value.approvalSnapshot === undefined || isApprovalSnapshot(value.approvalSnapshot)) &&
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
    if (req.body?.action === 'claim-approval') {
      const login = req.body.login;
      if (typeof login !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(login)) return res.status(400).end();
      const approval = await claimApproval(pilot.user, pilot.channel, login);
      return approval ? res.status(200).json(approval) : res.status(204).end();
    }
    if (req.body?.action === 'finish-approval') {
      const { id, lease, result } = req.body;
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) ||
          typeof lease !== 'string' || !/^[a-f0-9-]{36}$/.test(lease) || !isApprovalResult(result)) return res.status(400).end();
      const item = await finishApproval(id, lease, pilot.user, pilot.channel, result);
      if (!item) return res.status(409).end();
      await sendApprovalFeedback(item);
      return res.status(204).end();
    }
    if (req.body?.action === 'claim') {
      const next = await claimMention();
      if (!next) return res.status(204).end();
      if (next.job.channel !== pilot.channel) return res.status(409).end();
      if (!next.result) await updateProgress(next.job, 'reading').catch(() => {});
      const messages = next.result ? null : await getThreadReplies(next.job.channel, next.job.threadTs);
      const thread = Array.isArray(messages) ? messages.slice(0, 24).map((message) => ({
        author: message.user,
        text: message.text?.slice(0, 1500),
      })) : null;
      const { originalText: _originalText, ...job } = next.job;
      return res.status(200).json({ ...next, job, thread, approvalUrl: requestedPrReview(job.text) });
    }

    const { action, id, lease, draft, stage } = req.body ?? {};
    if (typeof id !== 'string' || !/^Ev[A-Z0-9]+$/i.test(id) ||
        typeof lease !== 'string' || !/^[a-f0-9-]{36}$/.test(lease)) {
      return res.status(400).end();
    }
    if (action === 'progress') {
      if (typeof stage !== 'string' || !Object.prototype.hasOwnProperty.call(progressLabels, stage)) return res.status(400).end();
      const job = await getLeasedMention(id, lease);
      if (!job || job.channel !== pilot.channel) return res.status(409).end();
      await updateProgress(job, stage as Progress);
      return res.status(204).end();
    }
    if (action !== 'finish' || !isDraft(draft)) return res.status(400).end();
    const saved = await storeDraft(id, lease, draft);
    if (!saved || saved.job.channel !== pilot.channel) return res.status(409).end();
    if (saved.draft.status !== 'ignored') {
      const sourceUrl = `https://app.slack.com/archives/${pilot.channel}/p${saved.job.messageTs.replace('.', '')}`;
      const sections = saved.draft.status === 'failed'
        ? ['本次调查未完成。请查看原消息后手动跟进。']
        : [`调查结论\n${saved.draft.findings}`, `回复草稿\n${saved.draft.reply}`];
      if (!saved.dmSent) {
        await sendInvestigationDm(pilot.user, sourceUrl, sections);
        await markPublication(id, lease, 'dmSent');
      }
    }
    if (!saved.threadSent && saved.job.requester) {
      const answer = saved.draft.status === 'ignored' ? '想查什么？发个问题或 PR 链接。'
        : saved.draft.status === 'failed' ? '这次没查完。可以点「转人工」请 Bob 跟进。'
          : saved.draft.requesterReply?.trim() || '这次没有可以分享的结论，Bob 会跟进。';
      const cardTs = await ensureCard(saved.job);
      if (!cardTs) return res.status(503).end();
      await saveHandoff(saved.job, answer);
      const buttons = [
        { type: 'button', text: { type: 'plain_text', text: '转人工' }, action_id: threadHandoffAction,
          value: `${id}:${saved.job.messageTs}:${saved.job.threadTs}` },
      ];
      const pr = saved.draft.status === 'draft' ? requestedPrReview(saved.job.text) : undefined;
      const snapshot = pr && saved.draft.approvalSnapshot?.url === pr ? saved.draft.approvalSnapshot : undefined;
      const verification = saved.draft.verification?.trim() || '在测试环境复现一次，核对实际结果是否符合上面的结论。';
      const secondary = snapshot
        ? { type: 'button', text: { type: 'plain_text', text: '直接 A' }, action_id: oneClickApprovalAction,
          accessibility_label: `直接 Approve 版本 ${snapshot.head.slice(0, 12)}`, value: JSON.stringify(snapshot) }
        : !pr && saved.draft.status === 'draft'
          ? { type: 'button', text: { type: 'plain_text', text: '怎么验证' }, style: 'primary',
            action_id: verificationAction, value: verification }
          : null;
      const formatted = formatCardAnswer(answer);
      await updateBlockMessage(pilot.channel, cardTs, [
        { type: 'section', block_id: answerBlockId, text: formatted.text },
        { type: 'divider' },
        { type: 'actions', elements: secondary ? [...buttons, secondary] : buttons },
      ], formatted.fallback);
      await markPublication(id, lease, 'threadSent');
    }
    await completeMention(id, lease);
    return res.status(204).end();
  } catch {
    console.error('[bob-agent] Worker request failed', { action: req.body?.action === 'finish' ? 'finish' : 'claim' });
    return res.status(503).end();
  }
}
