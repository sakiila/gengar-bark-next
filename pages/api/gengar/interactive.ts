import { NextApiRequest, NextApiResponse } from 'next';
import mcpActionsHandler from './mcp-actions';
import { verifySlackEvent } from '@/lib/slack/verify-event';
import { getPilotConfig } from '@/lib/bob-agent/intake';
import { handoffAction, handleHandoff } from '@/lib/bob-agent/handoff';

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

    if (actionId === handoffAction) {
      if (!verifySlackEvent(raw, req.headers)) return res.status(403).end();
      const pilot = getPilotConfig();
      const id = payload.actions[0].value;
      const requester = payload.user?.id;
      if (!pilot || payload.type !== 'block_actions' || payload.team?.id !== pilot.team ||
          (payload.channel?.id ?? payload.container?.channel_id) !== pilot.channel ||
          typeof id !== 'string' || !/^Ev[A-Z0-9]+$/i.test(id) ||
          typeof requester !== 'string' || !/^[UW][A-Z0-9]+$/.test(requester)) return res.status(403).end();
      res.status(200).end();
      try {
        await handleHandoff(id, pilot.channel, requester, pilot.user);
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

