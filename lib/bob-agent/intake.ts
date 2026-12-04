export function getPilotConfig() {
  const { BOB_AGENT_TEAM_ID: team, BOB_AGENT_CHANNEL_ID: channel,
    BOB_AGENT_USER_ID: user, BOB_AGENT_WORKER_TOKEN: token } = process.env;
  if (!team || !channel || !user || !token || token.length < 32) return null;
  return { team, channel, user, token };
}

export interface MentionJob {
  id: string;
  channel: string;
  requester?: string;
  threadTs: string;
  messageTs: string;
  text: string;
  originalText?: string;
}

const slackTimestamp = /^\d+\.\d+$/;
const hasWords = new RegExp('[\\p{L}\\p{N}]', 'u');

export function getMentionJob(payload: any, config: NonNullable<ReturnType<typeof getPilotConfig>>): MentionJob | null {
  const event = payload.event;
  if (payload.type !== 'event_callback' || payload.team_id !== config.team ||
      payload.is_ext_shared_channel || event?.type !== 'message' || event.channel_type !== 'group' ||
      event.channel !== config.channel || typeof event.user !== 'string' || !/^[UW][A-Z0-9]+$/.test(event.user) ||
      event.bot_id || event.bot_profile || event.app_id || event.hidden || event.subtype ||
      typeof event.text !== 'string' || !slackTimestamp.test(event.ts) ||
      !/^Ev[A-Z0-9]+$/i.test(payload.event_id ?? '')) return null;

  const mention = `<@${config.user}>`;
  const visibleText = event.text.replace(/```[\s\S]*?```|`[^`\n]*`/g, '')
    .split('\n').filter((line: string) => !/^\s*(?:>|&gt;)/.test(line)).join('\n');
  if (!visibleText.includes(mention)) return null;
  const request = visibleText.replaceAll(mention, '').trim();
  if (!hasWords.test(request) || /^(?:fyi|cc|thanks|thank you|收到|谢谢|辛苦了)[.!，。！ ]*$/i.test(request)) return null;

  return {
    id: payload.event_id,
    channel: event.channel,
    requester: event.user,
    threadTs: slackTimestamp.test(event.thread_ts) ? event.thread_ts : event.ts,
    messageTs: event.ts,
    text: event.text.slice(0, 4000),
    ...(event.text.length > 4000 ? { originalText: event.text.slice(0, 40000) } : {}),
  };
}
