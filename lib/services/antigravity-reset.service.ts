import { getCache, setCacheEx } from '../upstash/upstash';
import {
  buildTimelineEventBlocks,
  CHECK_INTERVAL_MS,
  getSlackClient,
  INITIAL_CATCHUP_WINDOW_MS,
} from './codex-timeline.service';

const EVENTS_URL = 'https://nextreset.org/api/v1/antigravity/events.json';
const VARUN_HANDLE = '_mohansolo';
const VARUN_NAME = 'Varun Mohan';
const VARUN_ICON_URL =
  'https://pbs.twimg.com/profile_images/1658293192549339138/V0Y7u33__200x200.jpg';

interface ResetEvidence {
  author: string;
  publishedAt: string;
  sourceUrl: string;
  text: string;
}

interface ConfirmedReset {
  id: string;
  confirmedAt: number;
  origin: string;
  post: ResetEvidence;
}

function isPublicXPost(post: ResetEvidence): boolean {
  return Boolean(post?.text && Number.isFinite(Date.parse(post.publishedAt))
    && /^https:\/\/x\.com\/[a-z0-9_]+\/status\/\d+$/i.test(post.sourceUrl));
}

export async function fetchConfirmedAntigravityResets(): Promise<ConfirmedReset[]> {
  const response = await fetch(EVENTS_URL, {
    headers: {
      'User-Agent': 'GengarBarkAntigravityMonitor/1.0',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`NextReset events returned HTTP ${response.status}`);
  }

  const data = await response.json();
  if (data?.schemaVersion !== '1.0' || data.productId !== 'antigravity'
    || !Array.isArray(data.events)) {
    throw new Error('Unexpected NextReset Antigravity event feed');
  }

  const resets: ConfirmedReset[] = [];
  for (const event of data.events) {
    if (event?.eventType !== 'extra_public_reset' || event.lifecycle !== 'confirmed'
      || typeof event.eventId !== 'string' || !Array.isArray(event.evidence)) {
      continue;
    }
    const confirmedAt = Date.parse(event.confirmedAt);
    const evidence = (event.evidence as ResetEvidence[]).filter(isPublicXPost);
    const confirmation = evidence.find((post) => Date.parse(post.publishedAt) === confirmedAt);
    if (!confirmation) continue;

    const post = evidence.find((item) => item.author === VARUN_HANDLE) ?? confirmation;
    resets.push({ id: event.eventId, confirmedAt, origin: event.origin, post });
  }
  return resets.sort((a, b) => b.confirmedAt - a.confirmedAt);
}

export async function postAntigravityReset(
  reset: ConfirmedReset,
  channel: string,
  options?: { test?: boolean },
) {
  const prefix = options?.test ? '*[Test · latest confirmed reset]*\n\n' : '';
  const originalAuthor = reset.post.author === VARUN_HANDLE ? '' : `@${reset.post.author}: `;
  const originalText = reset.post.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const summary = `${prefix}${originalAuthor}${originalText}`;
  const blocks = buildTimelineEventBlocks({
    summary,
    announced_at: reset.post.publishedAt,
    url: reset.post.sourceUrl,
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
  const resets = await fetchConfirmedAntigravityResets();
  const recent = resets.filter((reset) => reset.origin === 'live'
    && reset.confirmedAt <= nowMs && nowMs - reset.confirmedAt <= INITIAL_CATCHUP_WINDOW_MS);

  for (const reset of recent.reverse()) {
    const key = `antigravity:reset:sent:${channel}:${reset.id}`;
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
