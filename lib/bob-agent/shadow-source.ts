import { WebClient } from '@slack/web-api';
import { canShareShadowDraft, getThreadReplies } from '@/lib/slack/gengar-bolt';
import type { MentionJob, getPilotConfig } from './intake';

type Pilot = NonNullable<ReturnType<typeof getPilotConfig>>;

// null denies access. An empty array means the caller only needed an access check.
export async function readShadowSource(job: MentionJob, pilot: Pilot, includeThread: boolean) {
  if (!job.shadow || job.repair || !/^[CG][A-Z0-9]+$/.test(job.channel)) return null;
  if (!job.shadowReader) {
    if (!await canShareShadowDraft(job.channel, pilot.user)) return null;
    return includeThread ? getThreadReplies(job.channel, job.threadTs) : [];
  }

  const token = process.env.SLACK_USER_TOKEN;
  if (!pilot.shadow || !token || job.shadowReader !== pilot.user) return null;
  const client = new WebClient(token, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true });
  try {
    const identity = await client.auth.test();
    if (identity.user_id !== pilot.user || identity.team_id !== pilot.team || identity.bot_id) return null;
    const result = await client.conversations.replies({
      channel: job.channel, ts: job.threadTs, inclusive: true, limit: includeThread ? 200 : 1,
    });
    if (result.messages?.[0]?.ts !== job.threadTs) return null;
    if (!includeThread) return [];
    // Keep the root and latest replies, matching the worker's context limit.
    const root = result.messages[0];
    let recent = result.messages.slice(1).slice(-23);
    let cursor = result.response_metadata?.next_cursor;
    while (cursor) {
      const page = await client.conversations.replies({ channel: job.channel, ts: job.threadTs, cursor, limit: 200 });
      recent = recent.concat(page.messages ?? []).slice(-23);
      cursor = page.response_metadata?.next_cursor;
    }
    return [root, ...recent];
  } catch (error) {
    const code = (error as { data?: { error?: string } }).data?.error;
    if (code && ['channel_not_found', 'not_in_channel', 'thread_not_found', 'missing_scope',
      'invalid_auth', 'token_revoked', 'account_inactive'].includes(code)) return null;
    throw new Error('Unable to verify Slack shadow source');
  }
}
