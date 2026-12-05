import { redis } from '@/lib/upstash/upstash';
import type { MentionJob } from './intake';

const key = (id: string) => `gengar:bob-agent:search:v1:${id}`;

export async function rememberSearchToken(job: MentionJob, token: unknown) {
  if (job.intent !== 'cs_ticket' || typeof token !== 'string' || !token || token.length > 1500) return;
  await redis.set(key(job.id), { token }, { ex: 300 });
}

export async function findHistoricalCs(job: MentionJob) {
  const channel = process.env.BOB_AGENT_CS_SEARCH_CHANNEL;
  const issue = job.text.match(/\bCS-[1-9]\d*\b/i)?.[0].toUpperCase();
  if (job.intent !== 'cs_ticket' || !issue || !/^C[A-Z0-9]+$/.test(channel ?? '') ||
      process.env.BOB_AGENT_PILOT_EXTRAS !== '1') return [];
  try {
    const action = await redis.eval<string[], { token?: string }>(`
      local data = redis.call('GET', KEYS[1])
      redis.call('DEL', KEYS[1])
      return data or '{}'
    `, [key(job.id)], []);
    if (!action.token) return [];
    const response = await fetch('https://slack.com/api/assistant.search.context', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action_token: action.token, query: `"${issue}" in:<#${channel}>`,
        content_types: ['messages'], channel_types: ['public_channel'], disable_semantic_search: true,
        limit: 5,
      }),
    });
    const result = await response.json();
    if (!result.ok || !Array.isArray(result.results?.messages)) return [];
    return result.results.messages.filter((row: any) =>
      row.channel_id === channel && typeof row.content === 'string' &&
      new RegExp(`\\b${issue}\\b`, 'i').test(row.content) &&
      typeof row.permalink === 'string' && /^https:\/\/[\w-]+\.slack\.com\/archives\/C[A-Z0-9]+\/p\d+/.test(row.permalink),
    ).slice(0, 3).map((row: any) => ({
      issue, url: row.permalink, source: 'Slack Real-time Search', excerpt: row.content.slice(0, 1000),
    }));
  } catch {
    return [];
  }
}
