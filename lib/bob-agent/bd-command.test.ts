import { command, engineering } from './bd-command';

const cfg = { team:'T1', user:'U1', botUser:'U2' };
const event = { type:'app_mention', channel:'C1', user:'U1', text:'<@U2> 帮我处理一下',
  ts:'1798396250.489599', thread_ts:'1798396200.123456' };
const payload = { type:'event_callback', team_id:'T1', is_ext_shared_channel:false, event };

test('both subscriptions produce the same id and preserve root', () => {
  const src = command(payload, cfg);
  expect(src?.root).toBe(event.thread_ts);
  expect(command({...payload,event:{...event,type:'message'}},cfg)).toEqual(src);
  expect(command({...payload,event:{...event,thread_ts:undefined}},cfg)?.root).toBe(event.ts);
});
test.each([{user:'U9'}, {bot_id:'B1'}, {app_id:'A1'}, {subtype:'message_changed'},
  {edited:{}}, {channel:'D1'}, {text:'> <@U2> 帮我处理一下'}, {text:'<@U9> 帮我处理一下'},
  {text:'<@U2> 帮我处理一下吗'}, {text:'<@U2> 看一下'}])('reject %j', changes => {
  expect(command({...payload,event:{...event,...changes}},cfg)).toBeNull();
});
test('reject external and wrong teams',()=>{
  expect(command({...payload,is_ext_shared_channel:true},cfg)).toBeNull();
  expect(command({...payload,team_id:'T9'},cfg)).toBeNull();
});
test('distinguish technical contexts',()=>{
  expect(engineering('帮我处理一下，会议安排')).toBe(false);
  expect(engineering('MER-123 pricing issue')).toBe(true);
  expect(engineering('这个接口超时了')).toBe(true);
});
