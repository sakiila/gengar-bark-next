import { getCache, setCacheEx } from '../upstash/upstash';
import {
  buildTimelineEventBlocks,
  CHECK_INTERVAL_MS,
  getSlackClient,
  INITIAL_CATCHUP_WINDOW_MS,
} from './codex-timeline.service';

const EVENTS_URL = 'https://resetgemini.com/data/resets.json';
const VARUN_HANDLE = '_mohansolo';
const VARUN_NAME = 'Varun Mohan';
const VARUN_ICON_URL =
  'https://pbs.twimg.com/profile_images/1658293192549339138/V0Y7u33__200x200.jpg';

interface ResetAnnouncement {
  id: string;
  author: string;
  publishedAt: string;
  sourceUrl: string;
  text: string;
}

async function fetchAntigravityResetAnnouncements(): Promise<ResetAnnouncement[]> {
  const response = await fetch(EVENTS_URL, {
    headers: {
      'User-Agent': 'GengarBarkAntigravityMonitor/1.0',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`ResetGemini events returned HTTP ${response.status}`);
  }

  const data = await response.json();
  if (data?.meta?.api_version !== 'v1' || !Array.isArray(data.data)) {
    throw new Error('Unexpected ResetGemini event feed');
  }

  const resets: ResetAnnouncement[] = [];
  for (const event of data.data) {
    if (event?.product !== 'antigravity' || event.kind !== 'reset' || event.scope !== 'all'
      || event.source?.type !== 'x_post' || typeof event.source.url !== 'string'
      || typeof event.announced_at !== 'string' || !Number.isFinite(Date.parse(event.announced_at))
      || typeof event.text !== 'string' || !event.text.trim()) {
      continue;
    }
    const post = /^https:\/\/x\.com\/([a-z0-9_]+)\/status\/(\d+)$/i.exec(event.source.url);
    if (!post || event.id !== post[2]) continue;

    resets.push({
      id: post[2],
      author: post[1],
      publishedAt: event.announced_at,
      sourceUrl: event.source.url,
      text: event.text,
    });
  }
  return resets.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
}

async function postAntigravityReset(reset: ResetAnnouncement, channel: string) {
  const originalAuthor = reset.author.toLowerCase() === VARUN_HANDLE ? '' : `@${reset.author}: `;
  const originalText = reset.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const summary = `${originalAuthor}${originalText}`;
  const blocks = buildTimelineEventBlocks({
    summary,
    announced_at: reset.publishedAt,
    url: reset.sourceUrl,
  });

  return getSlackClient().chat.postMessage({
    channel,
    text: summary,
    blocks,
    username: VARUN_NAME,
    icon_url: VARUN_ICON_URL,
    unfurl_links: false,
    unfurl_media: false,
  });
}

export async function checkAntigravityResets(channel: string, nowMs = Date.now()) {
  const resets = await fetchAntigravityResetAnnouncements();
  const recent = resets.filter((reset) => {
    const age = nowMs - Date.parse(reset.publishedAt);
    return age >= 0 && age <= INITIAL_CATCHUP_WINDOW_MS;
  });

  for (const reset of recent) {
    // Keep the existing key format for events already sent from NextReset.
    const key = `antigravity:reset:sent:${channel}:antigravity-${reset.id}`;
    if (await getCache(key)) continue;

    // Keep a successful post in memory until Redis acknowledges it.
    if (!postedAwaitingCache.has(key)) {
      await postAntigravityReset(reset, channel);
      postedAwaitingCache.add(key);
    }
    await setCacheEx(key, '1', 2 * INITIAL_CATCHUP_WINDOW_MS / 1000);
    postedAwaitingCache.delete(key);
  }
}

const postedAwaitingCache = new Set<string>();

declare global {
  var __antigravityResetInterval: NodeJS.Timeout | undefined;
}

export function startAntigravityResetMonitor(channel: string) {
  if (globalThis.__antigravityResetInterval) return;

  let checking = false;
  async function check() {
    if (checking) return;
    checking = true;
    try {
      await checkAntigravityResets(channel);
    } catch (error) {
      console.error('[AntigravityReset] Check failed:', error);
    } finally {
      checking = false;
    }
  }

  setTimeout(check, 10000).unref();
  globalThis.__antigravityResetInterval = setInterval(check, CHECK_INTERVAL_MS);
  globalThis.__antigravityResetInterval.unref();
}
