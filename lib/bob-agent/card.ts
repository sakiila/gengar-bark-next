import { markdownBlock, needsMarkdown, withMarkdown } from '@/lib/slack/ai-markdown';
import { randomUUID } from 'node:crypto';
import { getThreadReplies, postBlockMessage, updateBlockMessage } from '@/lib/slack/gengar-bolt';
import { reserveCard, saveCard } from './queue';
import type { MentionJob } from './intake';

export const verificationAction = 'bob_agent_verification';

type CardSection = { type: 'section'; text: { type: string; text: string; verbatim?: boolean } };

function answerLayout(blockId: string, block: CardSection) {
  return {
    type: 'layout',
    block_id: blockId,
    label: 'Gengar',
    grid_lines: 'none',
    rows: [{ items: [{ block }] }],
    fallback: [block],
  };
}

export function formatCardAnswer(answer: string) {
  const escaped = answer.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const text = escaped.length <= 3000
    ? { type: 'mrkdwn', text: escaped, verbatim: true }
    : { type: 'plain_text', text: answer };
  return { text, fallback: escaped };
}

function resultCard<T>(blockId: string, actionBlockId: string, answer: string, buttons: T[], rich: boolean) {
  const formatted = formatCardAnswer(answer);
  return {
    blocks: [
      ...(rich && needsMarkdown(answer) ? [
        { type: 'context', block_id: blockId, elements: [{ type: 'plain_text', text: 'Gengar' }] },
        markdownBlock(answer),
      ] : [answerLayout(blockId, { type: 'section', text: rich ? formatted.text : { type: 'plain_text', text: answer } })]),
      { type: 'actions', block_id: actionBlockId, elements: buttons },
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

export async function publishResultCard<T>(job: MentionJob, blockId: string, answer: string, buttons: T[]) {
  const lease = randomUUID();
  const reservation = await reserveCard(job.id, lease);
  const actionBlockId = `bob_agent_result_${job.id}`;
  const render = (rich: boolean) => resultCard(blockId, actionBlockId, answer, buttons, rich);
  if (reservation.ts) {
    // Also handles cards created before the native status rollout.
    const existing = reservation.ts;
    await withMarkdown(rich => {
      const card = render(rich);
      return updateBlockMessage(job.channel, existing, card.blocks, card.text);
    });
    return reservation.ts;
  }
  if (!reservation.create) return undefined;
  let ts: string | undefined;
  if (reservation.recover) {
    const messages = await getThreadReplies(job.channel, job.threadTs);
    if (!Array.isArray(messages)) throw new Error('Could not check for an existing result card');
    ts = messages.find(message =>
      message.bot_id && message.blocks?.some(block => block.block_id === actionBlockId))?.ts;
  }
  if (!ts) {
    const posted = await withMarkdown(rich => {
      const card = render(rich);
      return postBlockMessage(job.channel, job.threadTs, card.blocks, card.text);
    });
    ts = posted.ts;
  }
  return ts && await saveCard(job.id, lease, ts) ? ts : undefined;
}

export function requestedPrReview(text: string): string | undefined {
  if (!/(?:\breview\b|审核|审查|过一下|帮我看|看一下|看看|请看|看\s*(?:这个\s*)?PR|检查.*(?:PR|改动)|\bapprove\b|\ba\s*(?:一下|下))/i.test(text)) return undefined;
  const prs = Array.from(new Set(Array.from(text.matchAll(
    /https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*\/pull\/[1-9]\d*(?=[/?#\s>|)]|$)/g,
  ), ([url]) => url)));
  return prs.length === 1 ? `${prs[0]}/files` : undefined;
}
