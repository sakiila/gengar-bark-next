import { bookMeeting, meetingRequest, parseMeeting, selectSlot } from './meeting';

const input = '明天 14:00-17:00 30分钟 同步 <@U2> <@U2>';
const event = {type:'app_mention', text:'<@UB> 约会 ' + input,user:'U1',channel:'C1',ts:'1.1'};
const payload = {type:'event_callback',team_id:'T1',event};
const rooms = [{id:'big',capacity:10,name:'Big'},{id:'small',capacity:4,name:'Small'}];
const free = {busy:[]};
test('only accepts owner in internal workspace',()=>{
  const env = {...process.env,BOB_AGENT_TEAM_ID:'T1',BOB_AGENT_USER_ID:'U1',BOB_AGENT_BOT_USER_ID:'UB',GENGAR_CALENDAR:'enabled'};
  expect(meetingRequest(payload,env)).toBe(input);
  expect(meetingRequest({...payload,is_ext_shared_channel:true},env)).toBeUndefined();
  expect(meetingRequest({...payload,event:{...event,user:'U2'}},env)).toBeUndefined();
});
test('uses Shanghai date and skips conflicts and inaccessible calendars',()=>{
  const plan = parseMeeting(input,Date.parse('2027-01-01T17:00Z'))!;
  expect(plan.users).toEqual(['U2']);
  expect(new Date(plan.start).toISOString()).toBe('2027-01-03T06:00:00.000Z');
  const busy = [{start:'2027-01-03T06:00Z',end:'2027-01-03T06:22Z'}];
  const calendars = {big:free,small:free,user:{busy}};
  expect(selectSlot(plan,['user'],rooms,calendars)).toMatchObject({room:rooms[1],start:plan.start+1800000});
  expect(selectSlot(plan,['missing'],rooms,calendars)).toBeUndefined();
  expect(selectSlot({...plan,end:plan.start+plan.length},['user'],rooms,calendars)).toBeUndefined();
  expect(parseMeeting('明天 14:00 30分钟 同步 @name')).toBeUndefined();
});
test('retries use the same Google event ID and invite resource and colleague',async()=>{
  const original = process.env;
  const previous = global.fetch;
  process.env = {...original,BOB_AGENT_TEAM_ID:'T1',GENGAR_CALENDAR:JSON.stringify({owner:'owner@moego.pet',rooms})};
  const posts:any[] = [];
  const client = {users:{info:async()=>({user:{team_id:'T1',profile:{email:'guest@moego.pet'}}})},chat:{postEphemeral:jest.fn()}};
  global.fetch = jest.fn(async(url,opts)=>{
    if (String(url).includes('sendUpdates=all')) posts.push(JSON.parse(opts.body));
    return {ok:true,json:async()=>({access_token:'mock',calendars:{'owner@moego.pet':free,'guest@moego.pet':free,small:free,big:free},id:'mock'})};
  }) as any;
  try {
    for(let i=0;i<2;i++) await bookMeeting(input,event,client as any);
    expect(posts[0].id).toEqual(posts[1].id);
    expect(posts[0].attendees).toEqual([{email:'guest@moego.pet'},{email:'small',resource:true}]);
    expect(client.chat.postEphemeral).toHaveBeenCalledWith(expect.objectContaining({user:'U1',text:expect.stringContaining('待确认')}));
  } finally { global.fetch=previous; process.env=original; }
});

import { meetingIntent } from './meeting-intent';
test.each([
  ['明天下午帮我和 <@U2> <@U3> 找半小时聊一下需求评审，订个会议室。','明天 13:00-18:00 30分钟 需求评审 <@U2> <@U3>'],
  ['帮我约 <@U2> 后天下午三点半开个项目同步会','后天 15:30 30分钟 项目同步会 <@U2>'],
  ['明天14:00-17:00 帮我和 <@U2> 安排一个小时的需求评审','明天 14:00-17:00 60分钟 需求评审 <@U2>'],
  ['明天下午3点帮我约 <@U2> 讨论上线','明天 15:00 30分钟 讨论上线 <@U2>'],
])('natural scheduling %s',(text,expected)=>expect(meetingIntent(text)).toBe(expected));
test.each(['明天下午帮我看看 <@U2> 有空开会吗','取消明天下午和 <@U2> 的会议','明天下午别帮我约 <@U2>','帮我约 <@U2>','明天和 <@U2> 讨论需求','帮我约明天下午三点或四点和 <@U2> 讨论','帮我总结明天下午和 <@U2> 的会议','帮我查明天下午 <@U2> 的会议'])('no booking %s',text=>expect(meetingIntent(text)).toBeFalsy());
