import { answerBlocks, withMarkdown } from './ai-markdown';

test('preserves Markdown and separates evidence while escaping Slack control sequences', () => {
  const blocks = answerBlocks(['模拟回复\n## Review\n**ok** [PR](https://github.com) `code` <@U1> <!here>', '依据\nA'], true);
  expect(blocks.map(b => b.type)).toEqual(['context', 'markdown', 'context', 'markdown']);
  expect(blocks[1].text).toBe('## Review\n**ok** [PR](https://github.com) `code` &lt;@U1> &lt;!here>');
  expect(blocks[2].block_id).toBe('gengar_extra_1');
});

test('retries a definitive block error once with plain text', async () => {
  const send = jest.fn(async (rich: boolean) => {
    if (rich) throw { data: { error: 'invalid_blocks' } };
    return answerBlocks(['模拟回复\n**ok**'], rich);
  });
  expect(await withMarkdown(send)).toEqual([{ type: 'section', text: { type: 'plain_text', text: '模拟回复\n**ok**' } }]);
  expect(send.mock.calls).toEqual([[true], [false]]);
  expect(await withMarkdown(async rich => rich ? { ok: false, error: 'invalid_blocks' } : { ok: true })).toEqual({ ok: true });
});

test('avoids duplicate sends after network errors and does not mask permission failures', async () => {
  for (const error of [new Error('timeout'), { data: { error: 'missing_scope' } }]) {
    const send = jest.fn().mockRejectedValue(error);
    await expect(withMarkdown(send)).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(1);
  }
});
