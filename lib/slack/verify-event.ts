import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export function verifySlackEvent(rawBody: string, headers: IncomingHttpHeaders): boolean {
  const secret = process.env.SLACK_SIGNING_SECRET;
  const timestamp = headers['x-slack-request-timestamp'];
  const signature = headers['x-slack-signature'];
  if (!secret || typeof timestamp !== 'string' || !/^\d+$/.test(timestamp) ||
      typeof signature !== 'string' || !/^v0=[a-f0-9]{64}$/.test(signature)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300) return false;

  const expected = createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`).digest('hex');
  return timingSafeEqual(Buffer.from(signature.slice(3)), Buffer.from(expected));
}
