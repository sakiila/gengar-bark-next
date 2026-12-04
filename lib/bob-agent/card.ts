import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { acknowledgeMention, getThreadReplies, postBlockMessage, updateBlockMessage } from '@/lib/slack/gengar-bolt';
import { reserveCard, saveCard } from './queue';
import type { MentionJob } from './intake';

export const verificationAction = 'bob_agent_verification';
export const reviewLinkAction = 'bob_agent_review_link';
export const progressLabels = {
  reading: '正在读 thread',
  references: '正在查看关联资料',
  running: '正在调查',
  code: '正在查代码',
  drafting: '正在整理回复',
};
export type Progress = keyof typeof progressLabels;

function statusBlock(job: MentionJob, text: string) {
  return { type: 'section', block_id: `bob_agent_status_${job.id}`, text: { type: 'plain_text', text } };
}

export async function ensureCard(job: MentionJob): Promise<string | undefined> {
  const lease = randomUUID();
  for (let attempt = 0; attempt < 4; attempt++) {
    const reservation = await reserveCard(job.id, lease);
    if (reservation.ts) return reservation.ts;
    if (reservation.create) {
      let ts: string | undefined;
      if (reservation.recover) {
        const messages = await getThreadReplies(job.channel, job.threadTs);
        ts = Array.isArray(messages) ? messages.find(message =>
          message.bot_id && message.blocks?.some(block => block.block_id === `bob_agent_status_${job.id}`))?.ts : undefined;
      }
      if (!ts) {
        try {
          await acknowledgeMention(job.channel, job.messageTs);
        } catch {
          console.warn('[bob-agent] Could not react to mention');
        }
        const queued = '👀 已排队，等 Mac 接单';
        const posted = await postBlockMessage(job.channel, job.threadTs, [statusBlock(job, queued)], queued);
        ts = posted.ts;
      }
      if (ts && await saveCard(job.id, lease, ts)) return ts;
      return undefined;
    }
    if (attempt < 3) await delay(250);
  }
  return undefined;
}

export async function updateProgress(job: MentionJob, stage: Progress) {
  const ts = await ensureCard(job);
  if (!ts) return;
  const elapsed = Math.max(0, Math.floor(Date.now() / 1000 - Number(job.messageTs)));
  const text = `🔍 ${progressLabels[stage]} · 已用时 ${elapsed} 秒`;
  await updateBlockMessage(job.channel, ts, [statusBlock(job, text)], text);
}

export function requestedPrReview(text: string): string | undefined {
  if (!/(?:\breview\b|审核|审查|过一下|帮我看|看一下|看看|请看|看\s*(?:这个\s*)?PR|检查.*(?:PR|改动)|\bapprove\b)/i.test(text)) return undefined;
  const prs = Array.from(new Set(Array.from(text.matchAll(
    /https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*\/pull\/[1-9]\d*(?=[/?#\s>|)]|$)/g,
  ), ([url]) => url)));
  return prs.length === 1 ? `${prs[0]}/files` : undefined;
}
