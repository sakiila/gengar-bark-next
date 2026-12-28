import { meetingRequest, bookMeeting } from "@/lib/bob-agent/meeting";
import { WebClient } from "@slack/web-api";
import { command } from '@/lib/bob-agent/bd-command';
import { enqueue as enqueueBD } from '@/lib/bob-agent/bd-queue';
import { NextApiRequest, NextApiResponse } from 'next';
import { verifyRequest } from '@/lib/slack/slack';
import emojiChanged from '@/lib/events-handlers/emoji-changed';
import userStatusChanged from '@/lib/events-handlers/user-status-changed';
import channelCreated from '@/lib/events-handlers/channel-created';
import channelArchive from '@/lib/events-handlers/channel-archive';
import { response_container, send_response, set_suggested_prompts } from '@/lib/events-handlers/chat';
import { logger } from '@/lib/utils/logger';
import { teamJoin } from '@/lib/events-handlers/team-join';
import { userChange } from '@/lib/events-handlers/user-change';
import { monitorUserMessages } from '@/lib/events-handlers/message-monitor';
import { forwardPetMatchLinkShared } from '@/lib/events-handlers/pet-match-link-shared';
import { verifySlackEvent } from '@/lib/slack/verify-event';
import { getMentionJob, getPilotConfig } from '@/lib/bob-agent/intake';
import { enqueueMention, releaseMention } from '@/lib/bob-agent/queue';
import { acknowledgeMention, canShareShadowDraft, isOwnerBotDm, slackGroupIncludesUser } from '@/lib/slack/gengar-bolt';
import { pilotExtras, publishGengarHome } from '@/lib/bob-agent/home';
import { queueFollowUp, reactForJob, validUser } from '@/lib/bob-agent/thread-work';
import { rememberSearchToken } from '@/lib/bob-agent/case-search';
import { getRepairJob, isOwnerDm, isOwnerDmReply, resolveShadowFollowUp } from '@/lib/bob-agent/shadow-follow-up';

// Slack signs the exact JSON bytes, including whitespace and escaped characters.
export const config = { api: { bodyParser: false } };

// Create a request-scoped logger with context
const createRequestLogger = (req: NextApiRequest) => {
  return logger.scope('event-handler', {
    url: req.url,
    method: req.method,
    userAgent: req.headers['user-agent'],
    ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress,
  });
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const log = createRequestLogger(req);

  try {
    const chunks: Buffer[] = [];
    let bodySize = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bodySize += buffer.length;
      if (bodySize > 1024 * 1024) return res.status(413).end();
      chunks.push(buffer);
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    try {
      req.body = JSON.parse(rawBody);
    } catch {
      return res.status(400).end();
    }

    const eventData = {
      type: req.body.type,
      event_type: req.body.event?.type,
      timestamp: new Date().toISOString(),
      request_id: req.headers['x-request-id'] || undefined,
    };

    log.info('Incoming event request', eventData);

    const type = req.body.type;

    if (type === 'url_verification') {
      log.debug('Processing URL verification', { challenge: req.body.challenge });
      return res.status(200).json({ challenge: req.body.challenge });
    }

    if (type === 'event_callback' && req.body.event?.type === 'link_shared') {
      const status = await forwardPetMatchLinkShared(rawBody, req.headers);
      if (status !== 200) log.warn('Pet Match event relay failed', { status });
      return res.status(status).end();
    }

    const event = req.body.event;
    if (type === 'event_callback' && event?.type === 'app_home_opened') {
      if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
      res.status(200).end();
      if (event.tab === 'home' && validUser(event.user)) {
        await publishGengarHome(req.body.team_id, event.user).catch(() => log.warn('Could not publish Gengar Home'));
      }
      return;
    }
    const meeting = meetingRequest(req.body);
    if (meeting !== undefined) {
      if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
      res.status(200).end();
      await bookMeeting(meeting, event, new WebClient(process.env.SLACK_BOT_TOKEN))
        .catch(() => log.warn("Could not deliver meeting result"));
      return;
    }
    const pilot = getPilotConfig();
    const bd = pilot && process.env.GENGAR_BD_KEY && command(req.body, pilot);
    if (bd) {
      if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
      await enqueueBD(bd);
      return res.status(200).end();
    }
    // User subscriptions must never fall through to public pilot or forwarding handlers.
    if (type === 'event_callback' && event?.type === 'message' && ['channel', 'group'].includes(event.channel_type) &&
        Array.isArray(req.body.authorizations) && req.body.authorizations.some((auth: any) => auth?.is_bot === false) &&
        (!pilot?.shadow || req.body.team_id !== pilot.team)) {
      if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
      return res.status(200).end();
    }
    if (pilot?.shadow && pilot.repairRepo && type === 'event_callback' && req.body.team_id === pilot.team &&
        !req.body.is_ext_shared_channel && isOwnerDm(event, pilot.user)) {
      const job = getRepairJob(event, pilot.repairRepo);
      if (job) {
        if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
        if (await isOwnerBotDm(pilot.user, job.channel) && await enqueueMention(job)) await releaseMention(job.id);
        return res.status(200).end();
      }
    }
    if (pilot?.shadow && pilot.botUser && type === 'event_callback' && req.body.team_id === pilot.team &&
        !req.body.is_ext_shared_channel && isOwnerDmReply(event, pilot.user)) {
      if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
      const followUp = await resolveShadowFollowUp(event, pilot.botUser);
      if (followUp) {
        const { job } = followUp;
        if (job && await enqueueMention(job)) await releaseMention(job.id);
        return res.status(200).end();
      }
    }
    if (pilot?.shadow && type === 'event_callback' && req.body.team_id === pilot.team &&
        (event?.type === 'app_mention' || (event?.type === 'message' && ['channel', 'group'].includes(event.channel_type)))) {
      if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
      const job = await getMentionJob(req.body, pilot);
      res.status(200).end();
      if (job) {
        try {
          if ((job.shadowReader === pilot.user || await canShareShadowDraft(job.channel, pilot.user)) &&
              await enqueueMention(job)) await releaseMention(job.id);
        } catch {
          log.warn('Could not queue private Gengar draft');
        }
      }
      return;
    }
    if (pilot && type === 'event_callback' && ['message', 'app_mention'].includes(req.body.event?.type) &&
        req.body.event.channel === pilot.channel) {
      if (!verifySlackEvent(rawBody, req.headers)) return res.status(403).end();
      const followUpOnly = req.headers['x-gengar-local-followup'] === '1';
      const job = followUpOnly ? null : await getMentionJob(req.body, pilot, group => slackGroupIncludesUser(group, pilot.user));
      if (!job && pilotExtras() && req.body.team_id === pilot.team && !req.body.is_ext_shared_channel) {
        const followed = await queueFollowUp(pilot.channel, event);
        res.status(200).end();
        if (followed) await reactForJob(followed);
        return;
      }
      const queued = job && await enqueueMention(job);
      if (queued && job && pilotExtras()) {
        await rememberSearchToken(job, event.action_token ?? req.body.action_token).catch(() => {});
      }
      res.status(200).end();
      if (queued && job) {
        try {
          await acknowledgeMention(job.channel, job.messageTs);
        } catch {
          log.warn('Could not react to Gengar mention');
        } finally {
          await releaseMention(job.id).catch(() => log.warn('Could not release Gengar job immediately'));
        }
      }
      return;
    }

    if (!verifyRequest(req)) {
      log.warn('Invalid request signature');
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (type === 'event_callback') {
      const event_type = req.body.event.type;

      log.info('Processing event callback', {
        event_type,
        team_id: req.body.team_id,
        api_app_id: req.body.api_app_id,
      });

      res.status(200).end();

      try {
        switch (event_type) {
          case 'emoji_changed':
            await emojiChanged(req);
            break;
          case 'team_join':
            await teamJoin(req, res);
            break;
          case 'user_status_changed':
            await userStatusChanged(req, res);
            break;
          case 'user_change':
            await userChange(req, res);
            break;
          case 'channel_created':
            await channelCreated(req, res);
            break;
          case 'channel_archive':
            await channelArchive(req, res);
            break;
          case 'app_mention':
            await send_response(req, res);
            break;
          case 'assistant_thread_started':
            await set_suggested_prompts(req, res);
            break;
          case 'message':
            const { channel_type, hidden, bot_profile } = req.body.event;
            console.log(`[event.ts] Message event: channel_type=${channel_type}, hidden=${hidden}, bot_profile=${!!bot_profile}`);
            if (channel_type === 'im' && !hidden && !bot_profile) {
              console.log(`[event.ts] Routing to response_container`);
              await response_container(req, res);
            } else if (channel_type === 'channel' || channel_type === 'group') {
              console.log(`[event.ts] Routing to monitorUserMessages`);
              await monitorUserMessages(req, res);
            } else {
              console.log(`[event.ts] Message not routed: channel_type=${channel_type}, hidden=${hidden}, bot_profile=${!!bot_profile}`);
            }
            break;
          default:
            log.warn('Unhandled event type', {
              event_type,
              body: JSON.stringify(req.body),
            });
            break;
        }
      } catch (error) {
        log.error('Error processing event', error instanceof Error ? error : new Error('Unknown error'));
        if (!res.headersSent) {
          return res.status(500).json({ error: 'Internal server error' });
        }
      }
    }

    if (!res.headersSent) {
      return res.status(200).end();
    }
  } catch (error) {
    log.error('Fatal error in event handler', error instanceof Error ? error : new Error('Unknown error'));
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Internal server error' });
    }
  }
}
