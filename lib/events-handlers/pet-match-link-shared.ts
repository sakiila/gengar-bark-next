import type { IncomingHttpHeaders } from 'node:http';
import { verifySlackEvent } from '@/lib/slack/verify-event';

/** Forward the original Slack bytes so the game can verify the same signature. */
export async function forwardPetMatchLinkShared(rawBody: string, headers: IncomingHttpHeaders): Promise<number> {
  if (!verifySlackEvent(rawBody, headers)) return 403;
  const timestamp = headers['x-slack-request-timestamp'];
  const signature = headers['x-slack-signature'];

  const payload = JSON.parse(rawBody);
  const links: { url?: string }[] = Array.isArray(payload.event?.links) ? payload.event.links : [];
  const hasGameLink = links.some((link) => {
    try {
      const url = new URL(link.url ?? '');
      return url.origin === 'https://star.baobo.me';
    } catch {
      return false;
    }
  });
  if (!hasGameLink) return 200;

  const response = await fetch('https://star.baobo.me/api/slack/events', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': String(timestamp), 'x-slack-signature': String(signature) },
    body: rawBody,
    signal: AbortSignal.timeout(2000),
  });
  // A failed relay must remain retryable; Slack's retry header does not mean the game received it.
  return response.ok ? 200 : 502;
}
