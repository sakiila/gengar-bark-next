// Slack expands markdown into a variable number of blocks and discards its
// block_id. Use a separate, stable context marker for reading the reply back.
const heading = /^(模拟回复|追问回复|依据|调查结论|回复草稿|AI 回复)\n/;
const invalid = new Set(['invalid_blocks', 'invalid_blocks_format', 'msg_too_long', 'markdown_text_conflict']);

export function markdownBlock(text: string) {
  // Keep Slack control sequences from turning user-provided text into notifications.
  return { type: 'markdown', text: text.replace(/<(?=[@#!])/g, '&lt;') };
}

export function plainBlocks(text: string) {
  const chars = Array.from(text);
  const blocks = [];
  for (let i = 0; i < chars.length; i += 2900) {
    blocks.push({ type: 'section', text: { type: 'plain_text', text: chars.slice(i, i + 2900).join('') } });
  }
  return blocks;
}

export function answerBlocks(sections: string[], rich: boolean) {
  return sections.flatMap((text, index): any[] => {
    if (!rich) return plainBlocks(text);
    const label = text.match(heading)?.[1];
    if (!label) return [markdownBlock(text)];
    return [
      { type: 'context', block_id: index ? `gengar_extra_${index}` : 'gengar_answer',
        elements: [{ type: 'plain_text', text: label }] },
      markdownBlock(text.slice(label.length + 1)),
    ];
  });
}

// A timeout or ambiguous response may mean Slack has already posted the DM.
// Only retry a definitive block rejection, with the same destination.
export async function withMarkdown<T>(send: (rich: boolean) => Promise<T>): Promise<T> {
  try {
    const result = await send(true);
    const response = result as { ok?: boolean; error?: string } | undefined;
    if (response?.ok === false && invalid.has(response.error ?? '')) return send(false);
    return result;
  } catch (error) {
    const code = (error as { data?: { error?: string } })?.data?.error;
    if (!code || !invalid.has(code)) throw error;
    return send(false);
  }
}

function content(block: any): string {
  if (!block) return '';
  if (block.type === 'link') return block.text ? `[${block.text}](${block.url})` : block.url;
  if (block.type === 'emoji') return `:${block.name}:`;
  if (block.type === 'user') return `<@${block.user_id}>`;
  if (typeof block.text === 'string') return block.text;
  if (typeof block.text?.text === 'string') return block.text.text;
  if (!Array.isArray(block.elements)) return '';
  const parts = block.elements.map(content);
  if (block.type === 'rich_text_list') return parts.map((s: string) => '- ' + s).join('\n');
  return parts.join(block.type === 'rich_text' ? '\n' : '');
}

export function readMarkdownAnswer(blocks: any[], marker = 'gengar_answer') {
  const index = blocks.findIndex(block => block.type === 'context' && block.block_id === marker);
  if (index < 0) return undefined;
  const lines = [];
  for (const block of blocks.slice(index + 1)) {
    if (block.type === 'context' || block.type === 'actions') break;
    lines.push(content(block));
  }
  return lines.join('\n').trim().slice(0, 4000) || undefined;
}

// Preserve existing interactive layouts for short answers already supported by mrkdwn.
export function needsMarkdown(text: string) {
  return /(?:^|\n)(?:#{1,6}\s|[-+*]\s|\d+\.\s|>\s)|\*\*|__|\]\(https?:|\x60\x60\x60/.test(text);
}
