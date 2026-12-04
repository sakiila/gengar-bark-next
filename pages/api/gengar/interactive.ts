import { NextApiRequest, NextApiResponse } from 'next';
import mcpActionsHandler from './mcp-actions';
import { verifySlackEvent } from '@/lib/slack/verify-event';
import { getPilotConfig } from '@/lib/bob-agent/intake';
import { answerBlockId, handoffAction, handleHandoff, threadHandoffAction } from '@/lib/bob-agent/handoff';
import { readCardAnswerBlock, verificationAction } from '@/lib/bob-agent/card';
import { postEphemeralMessage } from '@/lib/slack/gengar-bolt';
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

    if (actionId === oneClickApprovalAction || actionId === approvalAction || actionId === confirmApprovalAction) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const requester = payload.user?.id;
      const value = payload.actions[0].value;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          typeof requester !== 'string' || !/^[UW][A-Z0-9]+$/.test(requester) || typeof value !== 'string') {
        return res.status(403).end();
      }
      const threadTs = payload.message?.thread_ts;
      const thread = typeof threadTs === 'string' && /^\d+\.\d+$/.test(threadTs) ? threadTs : undefined;
      res.status(200).end();
      if (requester !== pilot.user) {
        await postEphemeralMessage(pilot.channel, requester, '只有 Bob 可以提交 Approve。', undefined, thread);
        return;
      }
      if (actionId === oneClickApprovalAction) {
        const snapshot = JSON.parse(value);
        const cardTs = payload.container?.message_ts ?? payload.message?.ts;
        if (!isApprovalSnapshot(snapshot) || !thread || typeof cardTs !== 'string' || !/^\d+\.\d+$/.test(cardTs)) return;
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
      await postEphemeralMessage(pilot.channel, requester, '怎么验证', [
        { type: 'section', text: { type: 'plain_text', text: value } },
      ], threadTs);
      return;
    }

    if (actionId === handoffAction || actionId === threadHandoffAction) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const value = payload.actions[0].value;
      const requester = payload.user?.id;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          typeof value !== 'string' ||
          typeof requester !== 'string' || !/^[UW][A-Z0-9]+$/.test(requester)) return res.status(403).end();
      const isThread = actionId === threadHandoffAction;
      const action = isThread ? /^(Ev[A-Z0-9]+):(\d+\.\d+):(\d+\.\d+)$/i.exec(value) : /^(Ev[A-Z0-9]+)$/i.exec(value);
      if (!action) return res.status(403).end();
      const [, id, messageTs, threadTs] = action;
      const blocks = payload.message?.blocks;
      const answer = Array.isArray(blocks) ? readCardAnswerBlock(blocks.find(block => block?.block_id === answerBlockId)) : undefined;
      const source = isThread && answer !== undefined ? { messageTs, threadTs, answer } : undefined;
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

    // Route MCP-related actions to mcp-actions handler
    // Include template_select which is used in MCP add modal
    if (actionId.startsWith('mcp_') || actionId === 'template_select' || callbackId.startsWith('mcp_')) {
      return await mcpActionsHandler(req, res);
    }

    // Default response for unhandled actions
    res.status(200).send('');
  } catch (error) {
    console.error('Could not process Slack interaction');
    if (!res.headersSent) res.status(200).send('');
  }
}

