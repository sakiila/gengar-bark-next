import { answerBlocks, needsMarkdown, readMarkdownAnswer, withMarkdown } from '@/lib/slack/ai-markdown';
import { NextApiRequest, NextApiResponse } from 'next';
import { verifySlackEvent } from '@/lib/slack/verify-event';
import { handleClick, sendAction, skipAction, validClick } from '@/lib/bob-agent/confirm';
import { getPilotConfig } from '@/lib/bob-agent/intake';
import { answerBlockId, handoffAction, handleHandoff, pilotHandoffAction, threadHandoffAction } from '@/lib/bob-agent/handoff';
import { acknowledgeFeedback, feedbackAction, feedbackReasonCallback, openFeedbackReason, saveFeedback, saveFeedbackReason } from '@/lib/bob-agent/feedback';
import { readCardAnswerBlock, verificationAction } from '@/lib/bob-agent/card';
import { postEphemeralMessage } from '@/lib/slack/gengar-bolt';
import { getHomeAccess, homeDoneAction, homeRefreshAction, markHomeItemDone, pilotExtras, publishPilotHome } from '@/lib/bob-agent/home';
import { queueAndReact, queueRecheck, recheckAction, validTs, validUser } from '@/lib/bob-agent/thread-work';

const delegateShortcut = 'bob_agent_delegate_message';
import { approvalAction, confirmApproval, confirmApprovalAction, isApprovalSnapshot, oneClickApprovalAction,
  queueOneClickApproval, sendApprovalFeedback } from '@/lib/bob-agent/approval';

export const config = { api: { bodyParser: false } };

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > 1024 * 1024) return res.status(413).end();
      chunks.push(bytes);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    req.body = Object.fromEntries(new URLSearchParams(raw));
    const payload = JSON.parse(req.body.payload);
    const actionId = payload.actions?.[0]?.action_id || '';
    const callbackId = payload.view?.callback_id || '';

    if (actionId === sendAction || actionId === skipAction) {
      const pilot = getPilotConfig();
      if (!verifySlackEvent(raw, req.headers) || !pilot || !validClick(payload, pilot)) return res.status(403).end();
      res.status(200).end();
      await handleClick(payload, pilot).catch(() => console.error('Gengar confirmation could not be completed'));
      return;
    }

    if (getPilotConfig()?.shadow && actionId !== homeDoneAction && actionId !== homeRefreshAction &&
        (actionId.startsWith('bob_agent_') || payload.callback_id === delegateShortcut || callbackId === feedbackReasonCallback)) {
      return res.status(verifySlackEvent(raw, req.headers) ? 200 : 403).end();
    }

    if (actionId === recheckAction) {
      if (!verifySlackEvent(raw, req.headers) || !pilotExtras()) return res.status(403).end();
      const pilot = getPilotConfig();
      const threadTs = payload.message?.thread_ts;
      const replyTs = payload.container?.message_ts;
      const user = payload.user?.id;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          payload.container?.type !== 'message' || payload.container?.is_ephemeral === true ||
          !validUser(user) || !validTs(threadTs) || !validTs(replyTs) || payload.message?.ts !== replyTs) {
        return res.status(403).end();
      }
      res.status(200).end();
      const outcome = await queueRecheck(pilot.channel, replyTs, user, threadTs).catch(() => 'failed' as const);
      const feedback = {
        queued: '收到，我再看看。',
        duplicate: '这次已经点过了。有新信息的话，发在这条 thread 里再点。',
        expired: '这条回复过期了，重新 @ 我一下。',
        forbidden: '要原提问人来点。',
        failed: '这次没查上，再点一次试试。',
      };
      await postEphemeralMessage(pilot.channel, user, feedback[outcome], undefined, threadTs);
      return;
    }

    if (pilotExtras() && payload.type === 'message_action' && payload.callback_id === delegateShortcut) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const source = payload.message;
      if (!pilot || payload.team?.id !== pilot.team || payload.channel?.id !== pilot.channel ||
          !validUser(payload.user?.id) || !validTs(source?.ts) || typeof source.text !== 'string' || !source.text.trim()) {
        return res.status(200).end();
      }
      const text = source.text.slice(0, 4000);
      const intent = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*/i.test(text) ? 'pr_review'
        : /\bCS-[1-9]\d*\b/i.test(text) ? 'cs_ticket' : 'investigation';
      res.status(200).end();
      await queueAndReact({
        id: `EvShortcut${pilot.channel}M${source.ts.replace('.', '')}${payload.user.id}`,
        channel: pilot.channel, requester: payload.user.id, messageTs: source.ts,
        threadTs: validTs(source.thread_ts) ? source.thread_ts : source.ts, text,
        originalText: source.text.slice(0, 40000), intent,
      });
      return;
    }

    if (actionId === homeDoneAction || actionId === homeRefreshAction) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const access = getHomeAccess(payload.team?.id, payload.user?.id);
      if (!access || payload.type !== 'block_actions' || payload.view?.type !== 'home') return res.status(403).end();
      const selected = payload.actions[0].value;
      res.status(200).end();
      if (actionId === homeDoneAction && /^(?:(?:handoff|pr_review|cs_ticket):\d+\.\d+|low:[a-f0-9]{64})$/.test(selected ?? '')) {
        await markHomeItemDone(access.owner, access.channel, selected);
      }
      await publishPilotHome(access.owner, access.channel);
      return;
    }

    if (pilotExtras() && payload.type === 'view_submission' && callbackId === feedbackReasonCallback) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const id = payload.view.private_metadata;
      if (!pilot || payload.team?.id !== pilot.team || !validUser(payload.user?.id) ||
          typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return res.status(403).end();
      const state = payload.view.state?.values;
      await saveFeedbackReason(id, pilot.channel, payload.user.id, state?.reason?.choice?.selected_option?.value, state?.detail?.note?.value);
      return res.status(200).end();
    }

    const rating = feedbackAction.exec(actionId);
    if (rating) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const voter = payload.user?.id;
      const id = payload.actions[0].value;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          payload.container?.is_ephemeral !== true ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          typeof voter !== 'string' || !/^[UW][A-Z0-9]+$/.test(voter) ||
          typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return res.status(403).end();
      res.status(200).end();
      const { threadTs, first, score } = await saveFeedback(id, pilot.channel, voter, Number(rating[1]));
      if (threadTs) {
        if (pilotExtras() && first && score && score <= 2 && typeof payload.trigger_id === 'string') {
          await openFeedbackReason(payload.trigger_id, id).catch(() => {});
        }
        await acknowledgeFeedback(pilot.channel, voter, threadTs, payload.response_url, '收到，谢了。');
      }
      return;
    }

    if (actionId === oneClickApprovalAction || actionId === approvalAction || actionId === confirmApprovalAction) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const requester = payload.user?.id;
      const value = payload.actions[0].value;
      const thread = payload.message?.thread_ts ?? payload.container?.thread_ts;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          !validUser(requester) || !validTs(thread) || typeof value !== 'string') {
        return res.status(403).end();
      }
      res.status(200).end();
      if (requester !== pilot.user) {
        await postEphemeralMessage(pilot.channel, requester, '只有 Bob 可以提交 Approve。', undefined, thread);
        return;
      }
      if (actionId === oneClickApprovalAction) {
        const snapshot = JSON.parse(value);
        const cardTs = payload.container?.message_ts ?? payload.message?.ts;
        if (!isApprovalSnapshot(snapshot) || !validTs(cardTs)) return;
        await sendApprovalFeedback(await queueOneClickApproval(requester, pilot.channel, thread, cardTs, snapshot));
      } else if (actionId === approvalAction) {
        await postEphemeralMessage(pilot.channel, requester, '这条是旧版卡片。请重新 @Bob 生成绑定 PR 版本的一键批准按钮。', undefined, thread);
      } else {
        const fields = /^([a-f0-9]{64}):([a-f0-9-]{36})$/.exec(value);
        if (!fields) return;
        const item = await confirmApproval(fields[1], fields[2], requester, pilot.channel);
        if (item) await sendApprovalFeedback(item);
        else await postEphemeralMessage(pilot.channel, requester, '确认已过期，请重新点「直接 A」。', undefined, thread);
      }
      return;
    }

    if (actionId === verificationAction) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const requester = payload.user?.id;
      const value = payload.actions[0].value;
      const threadTs = payload.message?.thread_ts;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          typeof requester !== 'string' || !/^[UW][A-Z0-9]+$/.test(requester) ||
          typeof value !== 'string' || !value.trim() || value.length > 500 ||
          typeof threadTs !== 'string' || !/^\d+\.\d+$/.test(threadTs)) return res.status(403).end();
      res.status(200).end();
      const label = payload.actions[0].text?.text === '查看依据' ? '查看依据' : '怎么验证';
      await withMarkdown(rich => postEphemeralMessage(pilot.channel, requester, label,
        answerBlocks([value], rich && needsMarkdown(value)), threadTs));
      return;
    }

    if (actionId === handoffAction || actionId === threadHandoffAction || (pilotExtras() && actionId === pilotHandoffAction)) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const value = payload.actions[0].value;
      const requester = payload.user?.id;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          typeof value !== 'string' ||
          typeof requester !== 'string' || !/^[UW][A-Z0-9]+$/.test(requester)) return res.status(403).end();
      const isThread = actionId !== handoffAction;
      const action = isThread ? /^(Ev[A-Z0-9]+):(\d+\.\d+):(\d+\.\d+)$/i.exec(value) : /^(Ev[A-Z0-9]+)$/i.exec(value);
      if (!action) return res.status(403).end();
      const [, id, messageTs, threadTs] = action;
      const blocks = payload.message?.blocks;
      const answer = Array.isArray(blocks)
        ? readMarkdownAnswer(blocks, answerBlockId) ?? readCardAnswerBlock(blocks.find(block => block?.block_id === answerBlockId))
        : undefined;
      const replyTs = payload.message?.ts ?? payload.container?.message_ts;
      const source = isThread && answer !== undefined
        ? { messageTs, threadTs, answer, ...(validTs(replyTs) ? { replyTs } : {}) }
        : undefined;
      if (isThread && (!source || !source.answer.trim() || source.answer.length > 1500 ||
        (payload.message?.thread_ts && payload.message.thread_ts !== threadTs))) return res.status(403).end();
      res.status(200).end();
      try {
        if (source) await handleHandoff(id, pilot.channel, requester, pilot.user, source);
        else await handleHandoff(id, pilot.channel, requester, pilot.user);
      } catch {
        console.error('[bob-agent] Could not process handoff');
      }
      return;
    }

    console.log('Interactive handler:', { actionId, callbackId, type: payload.type });

    // Default response for unhandled actions
    res.status(200).send('');
  } catch (error) {
    console.error('Could not process Slack interaction');
    if (!res.headersSent) res.status(200).send('');
  }
}

