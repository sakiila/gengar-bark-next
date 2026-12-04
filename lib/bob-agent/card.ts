import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { acknowledgeMention, getThreadReplies, postBlockMessage, updateBlockMessage } from '@/lib/slack/gengar-bolt';
import { reserveCard, saveCard } from './queue';
import type { MentionJob } from './intake';

export const verificationAction = 'bob_agent_verification';
export const progressLabels = {
  reading: '我先看下 thread',
  references: '我看下相关资料',
  running: '我查一下',
  code: '我在看代码',
  drafting: '我整理一下',
};
export type Progress = keyof typeof progressLabels;

type CardSection = { type: 'section'; text: { type: string; text: string; verbatim?: boolean } };
type CardContext = { type: 'context'; elements: { type: 'plain_text'; text: string }[] };

export function borderedCard(blockId: string, ...blocks: (CardSection | CardContext)[]) {
  return {
    type: 'layout',
    block_id: blockId,
    label: 'Gengar',
    grid_lines: 'outer',
    rows: blocks.map(block => ({ items: [{ block }] })),
    fallback: blocks,
  };
}

export function progressCard(job: MentionJob, stage?: Progress, now = Date.now()) {
  const emoji = stage ? '🔍' : '👀';
  const label = stage ? progressLabels[stage] : '收到，排队中。';
  const blocks: (CardSection | CardContext)[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `${emoji} *${label}*` } },
  ];
  let text = `${emoji} ${label}`;
  if (stage) {
    const elapsed = Math.max(0, Math.floor(now / 1000 - Number(job.messageTs)));
    const timing = `已用时 ${elapsed} 秒`;
    blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: timing }] });
    text += ` · ${timing}`;
  }
  return { blocks: [borderedCard(`bob_agent_status_${job.id}`, ...blocks)], text };
}

export function formatCardAnswer(answer: string) {
  const escaped = answer.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const text = escaped.length <= 3000
    ? { type: 'mrkdwn', text: escaped, verbatim: true }
    : { type: 'plain_text', text: answer };
  return { text, fallback: escaped };
}

export function resultCard<T>(blockId: string, answer: string, buttons: T[]) {
  const formatted = formatCardAnswer(answer);
  return {
    blocks: [
      borderedCard(blockId, { type: 'section', text: formatted.text }),
      { type: 'actions', elements: buttons },
    ],
    text: formatted.fallback,
  };
}

export function readCardAnswer(value: { type?: string; text?: unknown } | undefined) {
  if (typeof value?.text !== 'string') return undefined;
  if (value.type !== 'mrkdwn') return value.text;
  return value.text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export function readCardAnswerBlock(block: {
  text?: Parameters<typeof readCardAnswer>[0];
  rows?: { items?: { block?: { text?: Parameters<typeof readCardAnswer>[0] } }[] }[];
  fallback?: { text?: Parameters<typeof readCardAnswer>[0] }[];
} | undefined) {
  return readCardAnswer(block?.rows?.[0]?.items?.[0]?.block?.text ?? block?.text ?? block?.fallback?.[0]?.text);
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
        const queued = progressCard(job);
        const posted = await postBlockMessage(job.channel, job.threadTs, queued.blocks, queued.text);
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
  const card = progressCard(job, stage);
  await updateBlockMessage(job.channel, ts, card.blocks, card.text);
}

export function requestedPrReview(text: string): string | undefined {
  if (!/(?:\breview\b|审核|审查|过一下|帮我看|看一下|看看|请看|看\s*(?:这个\s*)?PR|检查.*(?:PR|改动)|\bapprove\b)/i.test(text)) return undefined;
  const prs = Array.from(new Set(Array.from(text.matchAll(
    /https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*\/pull\/[1-9]\d*(?=[/?#\s>|)]|$)/g,
  ), ([url]) => url)));
  return prs.length === 1 ? `${prs[0]}/files` : undefined;
}
