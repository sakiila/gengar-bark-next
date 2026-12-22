import { createHash, timingSafeEqual } from 'node:crypto';
import type { NextApiRequest, NextApiResponse } from 'next';
import { preparePreview } from '@/lib/bob-agent/confirm';
import { readShadowSource } from '@/lib/bob-agent/shadow-source';
import { getPilotConfig } from '@/lib/bob-agent/intake';
import { answerBlockId, pilotHandoffAction, saveHandoff, threadHandoffAction } from '@/lib/bob-agent/handoff';
import { inviteFeedback } from '@/lib/bob-agent/feedback';
import { publishResultCard, requestedPrReview, verificationAction } from '@/lib/bob-agent/card';
import { claimApproval, finishApproval, isApprovalResult, isApprovalSnapshot, oneClickApprovalAction, sendApprovalFeedback } from '@/lib/bob-agent/approval';
import { claimMention, completeMention, getLeasedMention, markPublication, storeDraft, type Draft } from '@/lib/bob-agent/queue';
import { getThreadReplies, isOwnerBotDm, postEphemeralMessage, sendInvestigationDm, sendRepairDm } from '@/lib/slack/gengar-bolt';
import { addHomeItem, pilotExtras } from '@/lib/bob-agent/home';
import { followUpKinds, recheckAction, rememberThreadAnswer } from '@/lib/bob-agent/thread-work';
import { findHistoricalCs } from '@/lib/bob-agent/case-search';

export const config = { api: { bodyParser: { sizeLimit: '16kb' } } };
const workerProgressStages = new Set(['reading', 'references', 'running', 'code', 'drafting']);

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function isDraft(value: any): value is Draft {
  return value && ['draft', 'ignored', 'failed'].includes(value.status) &&
    typeof value.findings === 'string' && value.findings.length <= 2800 &&
    typeof value.reply === 'string' && value.reply.length <= 2800 &&
    (value.requesterReply === undefined || (typeof value.requesterReply === 'string' && value.requesterReply.length <= 1500)) &&
    (value.verification === undefined || (typeof value.verification === 'string' && value.verification.length <= 500)) &&
    (value.requesterEvidence === undefined || (typeof value.requesterEvidence === 'string' && value.requesterEvidence.length <= 500)) &&
    (value.waitFor === undefined || followUpKinds.includes(value.waitFor)) &&
    (value.recheckUnchanged === undefined || typeof value.recheckUnchanged === 'boolean') &&
    (value.approvalSnapshot === undefined || isApprovalSnapshot(value.approvalSnapshot)) &&
    (value.repairPrUrl === undefined || (typeof value.repairPrUrl === 'string' && value.repairPrUrl.length <= 200)) &&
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
    if (pilot.shadow && ['claim-approval', 'finish-approval'].includes(req.body?.action)) return res.status(204).end();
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
      if (next.job.repair) {
        if (!pilot.shadow || next.job.repair.repo !== pilot.repairRepo || next.job.requester !== pilot.user ||
            !await isOwnerBotDm(pilot.user, next.job.channel)) {
          await completeMention(next.job.id, next.lease);
          return res.status(204).end();
        }
        return res.status(200).json(next);
      }
      if (!next.job.shadow && next.job.channel !== pilot.channel) return res.status(409).end();
      const source = next.job.shadow ? await readShadowSource(next.job, pilot, !next.result) : undefined;
      if ((pilot.shadow && !next.job.shadow) || source === null) {
        await completeMention(next.job.id, next.lease);
        return res.status(204).end();
      }
      const [messages, historicalCases] = next.result ? [null, []] : await Promise.all([
        source ?? getThreadReplies(next.job.channel, next.job.threadTs), findHistoricalCs(next.job),
      ]);
      const thread = Array.isArray(messages) ? (messages.length > 24 ? [messages[0], ...messages.slice(-23)] : messages).map((message) => ({
        author: message.user,
        text: message.text?.slice(0, 1500),
      })) : null;
      const { originalText: _originalText, ...job } = next.job;
      return res.status(200).json({ ...next, job, thread, historicalCases,
        approvalUrl: job.shadow || job.recheck ? undefined : requestedPrReview(job.text) });
    }

    const { action, id, lease, draft, stage } = req.body ?? {};
    if (typeof id !== 'string' || !/^Ev[A-Z0-9]+$/i.test(id) ||
        typeof lease !== 'string' || !/^[a-f0-9-]{36}$/.test(lease)) {
      return res.status(400).end();
    }
    if (action === 'progress') {
      if (typeof stage !== 'string' || !workerProgressStages.has(stage)) return res.status(400).end();
      const job = await getLeasedMention(id, lease);
      if (!job || (!job.shadow && job.channel !== pilot.channel)) return res.status(409).end();
      return res.status(204).end();
    }
    if (action !== 'finish' || !isDraft(draft)) return res.status(400).end();
    const saved = await storeDraft(id, lease, draft);
    if (!saved || (!saved.job.shadow && saved.job.channel !== pilot.channel)) return res.status(409).end();
    if (saved.job.repair) {
      if (pilot.shadow && saved.job.repair.repo === pilot.repairRepo && saved.job.requester === pilot.user && !saved.dmSent) {
        const prefix = `https://github.com/${saved.job.repair.repo}/pull/`;
        const link = saved.draft.repairPrUrl;
        const prUrl = link?.startsWith(prefix) && /^[1-9]\d*$/.test(link.slice(prefix.length)) ? link : undefined;
        await sendRepairDm(pilot.user, saved.job.channel, saved.job.threadTs, saved.draft.reply, prUrl);
        await markPublication(id, lease, 'dmSent');
      }
      await completeMention(id, lease);
      return res.status(204).end();
    }
    if (saved.job.shadow || pilot.shadow) {
      if (saved.job.shadow && !saved.dmSent && await readShadowSource(saved.job, pilot, false)) {
        const { channel, threadTs, messageTs, shadowFollowUp } = saved.job;
        const sourceUrl = `https://app.slack.com/archives/${channel}/p${messageTs.replace('.', '')}?thread_ts=${threadTs}`;
        const draft = saved.draft;
        const reply = draft.status === 'ignored' ? (shadowFollowUp ? '这次没查到能回答你的信息。' : '建议不回复。') :
          draft.status === 'failed' ? '这次没有查完。' :
          draft.requesterReply?.trim() || draft.reply;
        const sections = [`${shadowFollowUp ? '追问回复' : '模拟回复'}\n${reply}`];
        if (draft.requesterEvidence?.trim()) sections.push(`依据\n${draft.requesterEvidence.trim()}`);
        if (pilot.shadow && process.env.BOB_AGENT_CONFIRM === '1' && !shadowFollowUp &&
            draft.status === 'draft' && draft.requesterReply?.trim()) {
          sections[0] = `回复草稿\n${reply}`;
          const controls = await preparePreview(pilot, saved.job, reply);
          await sendInvestigationDm(pilot.user, sourceUrl, sections, true, undefined, !!saved.job.shadowReader, controls);
        } else if (shadowFollowUp) {
          await sendInvestigationDm(pilot.user, sourceUrl, sections, true, shadowFollowUp);
        } else if (saved.job.shadowReader) {
          await sendInvestigationDm(pilot.user, sourceUrl, sections, true, undefined, true);
        } else {
          await sendInvestigationDm(pilot.user, sourceUrl, sections, true);
        }
        await markPublication(id, lease, 'dmSent');
      }
      await completeMention(id, lease);
      return res.status(204).end();
    }
    if (saved.job.recheck && saved.draft.status === 'draft' && saved.draft.recheckUnchanged && saved.job.requester) {
      if (!saved.threadSent) {
        await markPublication(id, lease, 'threadSent');
        await postEphemeralMessage(pilot.channel, saved.job.requester, '我又看了一遍，结论没变。', undefined, saved.job.threadTs).catch(() => {});
      }
      await completeMention(id, lease);
      return res.status(204).end();
    }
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
    if (!saved.threadSent && saved.job.requester && saved.draft.status !== 'ignored') {
      const answer = saved.draft.status === 'failed' ? '这次没查完，得再看一下。'
        : saved.draft.requesterReply?.trim() || '这次没有可以分享的结论，Bob 会跟进。';
      await saveHandoff(saved.job, answer);
      const extras = pilotExtras();
      const buttons = [
        { type: 'button', text: { type: 'plain_text', text: '转人工' }, action_id: extras ? pilotHandoffAction : threadHandoffAction,
          value: `${id}:${saved.job.messageTs}:${saved.job.threadTs}` },
      ];
      const pr = saved.draft.status === 'draft' ? requestedPrReview(saved.job.text) : undefined;
      const snapshot = pr && saved.draft.approvalSnapshot?.url === pr ? saved.draft.approvalSnapshot : undefined;
      const evidence = saved.draft.requesterEvidence?.trim();
      const secondary = snapshot
        ? { type: 'button', text: { type: 'plain_text', text: '直接 A' }, action_id: oneClickApprovalAction,
          accessibility_label: `直接 Approve 版本 ${snapshot.head.slice(0, 12)}`, value: JSON.stringify(snapshot) }
        : !pr && saved.draft.status === 'draft' && evidence
          ? { type: 'button', text: { type: 'plain_text', text: '查看依据' }, style: 'primary',
            action_id: verificationAction, value: evidence }
          : null;
      const recheck = extras && saved.draft.status === 'draft' && !saved.draft.waitFor
        ? { type: 'button', text: { type: 'plain_text', text: '再查一次' }, action_id: recheckAction,
          value: id, visible_to_user_ids: [saved.job.requester] }
        : null;
      const replyTs = await publishResultCard(saved.job, answerBlockId, answer,
        [...buttons, ...(secondary ? [secondary] : []), ...(recheck ? [recheck] : [])]);
      if (!replyTs) return res.status(503).end();
      if (extras && saved.draft.status === 'draft') {
        await rememberThreadAnswer(saved.job, replyTs, answer, saved.draft.waitFor);
        if (saved.job.intent === 'pr_review' || saved.job.intent === 'cs_ticket') {
          await addHomeItem(pilot.user, pilot.channel, saved.job.intent, saved.job.threadTs, saved.job.text).catch(() => {});
        }
      }
      await markPublication(id, lease, 'threadSent');
      if (saved.draft.status === 'draft' && !saved.draft.waitFor) {
        await inviteFeedback(saved.job, replyTs, answer).catch(() => {
          console.warn('[bob-agent] Could not show feedback invitation');
        });
      }
    }
    await completeMention(id, lease);
    return res.status(204).end();
  } catch {
    console.error('[bob-agent] Worker request failed', { action: req.body?.action === 'finish' ? 'finish' : 'claim' });
    return res.status(503).end();
  }
}
