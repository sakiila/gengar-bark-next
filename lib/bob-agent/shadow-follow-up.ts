import { readMarkdownAnswer } from '@/lib/slack/ai-markdown';
import type { MentionJob } from '@/lib/bob-agent/intake';
import { getInvestigationDmThread } from '@/lib/slack/gengar-bolt';

const timestamp = /^\d+\.\d{6}$/;
const sourceLink = /^<https:\/\/app\.slack\.com\/archives\/([CG][A-Z0-9]+)\/p(\d+)(\d{6})\?thread_ts=(\d+\.\d{6})\|查看原 thread>$/;

interface OwnerDm {
  type?: string;
  channel_type?: string;
  channel: string;
  ts: string;
  thread_ts?: string;
  user: string;
  text: string;
  subtype?: string;
  bot_id?: string;
  bot_profile?: unknown;
  app_id?: string;
  hidden?: boolean;
}

export function isOwnerDm(event: Partial<OwnerDm> | undefined, owner: string): event is OwnerDm {
  return event?.type === 'message' && event.channel_type === 'im' && event.user === owner &&
    !event.subtype && !event.bot_id && !event.bot_profile && !event.app_id && !event.hidden &&
    typeof event.channel === 'string' && /^D[A-Z0-9]+$/.test(event.channel) &&
    typeof event.ts === 'string' && timestamp.test(event.ts) &&
    typeof event.text === 'string' && Boolean(event.text.trim());
}

type DmReply = OwnerDm & { thread_ts: string };

export function isOwnerDmReply(event: Partial<OwnerDm> | undefined, owner: string): event is DmReply {
  return isOwnerDm(event, owner) && typeof event.thread_ts === 'string' &&
    timestamp.test(event.thread_ts) && Number(event.thread_ts) < Number(event.ts);
}

export function getRepairJob(event: OwnerDm, repo: string): MentionJob | null {
  const request = /^帮我开个[ \t]*PR(?:[\s:：，,。]+|$)([\s\S]*)$/i.exec(event.text.trim());
  if (!request) return null;
  return {
    id: `EvRepair${event.channel}M${event.ts.replace('.', '')}`,
    channel: event.channel,
    requester: event.user,
    messageTs: event.ts,
    threadTs: isOwnerDmReply(event, event.user) ? event.thread_ts : event.ts,
    text: request[1].trim().slice(0, 4000),
    shadow: true,
    repair: { repo },
  };
}

export async function resolveShadowFollowUp(event: DmReply, botUser: string): Promise<{ job: MentionJob | null } | null> {
  const messages = await getInvestigationDmThread(event.user, event.channel, event.thread_ts, event.ts);
  const root = messages.find(message => message.ts === event.thread_ts);
  if (root?.user !== botUser || !['Gengar 模拟回复', 'Gengar 回复草稿'].includes(root.text ?? '')) return null;

  const link = root.blocks?.find(block => block.type === 'section' && block.text?.type === 'mrkdwn');
  const source = link?.text?.text?.match(sourceLink);
  if (!source) return { job: null };

  let previousDraft = '';
  let previousTs = 0;
  for (const message of messages) {
    const ts = Number(message.ts);
    if (message.user !== botUser || !['Gengar 模拟回复', 'Gengar 回复草稿'].includes(message.text ?? '') || !(previousTs < ts && ts < Number(event.ts))) continue;
    const draft = message.blocks?.find(block => block.type === 'section' && block.text?.type === 'plain_text' &&
      /^(模拟回复|回复草稿|追问回复)\n/.test(block.text.text ?? ''));
    const answer = readMarkdownAnswer(message.blocks ?? []) ?? draft?.text?.text?.replace(/^(模拟回复|回复草稿|追问回复)\n/, '').trim();
    if (answer) {
      previousDraft = answer;
      previousTs = ts;
    }
  }
  if (!previousDraft) return { job: null };
  const [, channel, seconds, micros, threadTs] = source;
  return { job: {
    id: `EvShadowFollow${event.channel}M${event.ts.replace('.', '')}`,
    channel,
    threadTs,
    messageTs: `${seconds}.${micros}`,
    text: event.text.trim().slice(0, 4000),
    requester: event.user,
    shadow: true,
    ...(link?.block_id === 'shadow_owner_source' ? { shadowReader: event.user } : {}),
    shadowFollowUp: { dmChannel: event.channel, dmThreadTs: event.thread_ts, previousDraft },
  } };
}
