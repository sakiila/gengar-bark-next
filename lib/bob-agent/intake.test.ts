import { getMentionJob } from './intake';

const config = { team: 'T1', user: 'U1', botUser: 'U2', channel: 'C1', token: 'test',
  shadow: true, usergroups: new Set<string>(), repairRepo: undefined };
const section = (text: string) => [{ type: 'section', text: { type: 'mrkdwn', text } }];
const event = { type: 'message', channel: 'C1', channel_type: 'group', user: 'U3', bot_id: 'B3',
  app_id: 'A3', ts: '123.456', text: 'Bob PTAL',
  blocks: section('<https://github.com/MoeGolibrary/moego-api-v3/pull/1153|PR> <@U1> PTAL') };
const payload = { type: 'event_callback', event_id: 'Ev123', team_id: 'T1', api_app_id: 'A2',
  is_ext_shared_channel: false, authorizations: [{ team_id: 'T1', user_id: 'U1', is_bot: false }], event };
const job = (changes: object) => getMentionJob({ ...payload, event: { ...event, ...changes } }, config);

it('accepts an owner mention and PR in bot blocks, preserving shadow authorization and deduplication', async () => {
  expect(await job({})).toMatchObject({ id: 'EvC1M123456', shadowReader: 'U1', shadow: true,
    intent: 'pr_review', text: expect.stringContaining('/pull/1153') });
  expect(await job({ user: undefined, subtype: 'bot_message' })).toMatchObject({ shadow: true });
  expect(await job({ blocks: [], text: '<@U1> test' })).toMatchObject({ shadow: true });
});
it.each([{ user: 'U2' }, { app_id: 'A2' }, { user: 'U1' }, { subtype: 'message_changed' },
  { subtype: 'message_deleted' }, { hidden: true }, { blocks: section('<@U2>') }, { blocks: [] },
  { blocks: section('> <@U1>') }, { blocks: section('`<@U1>`') },
  { blocks: [{ type: 'section', text: { type: 'plain_text', text: '<@U1>' } }] },
])('rejects self, edits and non-mentions %j', async changes => expect(await job(changes)).toBeNull());
it('keeps public mode, shared channels and personal read boundaries', async () => {
  expect(await getMentionJob(payload, { ...config, shadow: false })).toBeNull();
  expect(await getMentionJob({ ...payload, is_ext_shared_channel: true }, config)).toBeNull();
  expect((await getMentionJob({ ...payload, authorizations: [] }, config))?.shadowReader).toBeUndefined();
});
it('supports rich user elements without parsing literal rich text as mentions', async () => {
  const blocks = (part: object) => [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [part] }] }];
  expect(await job({ blocks: blocks({ type: 'user', user_id: 'U1' }) })).toMatchObject({ shadow: true });
  expect(await job({ blocks: blocks({ type: 'text', text: '<@U1>' }) })).toBeNull();
});
