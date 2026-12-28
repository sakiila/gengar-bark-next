import { meetingIntent } from './meeting-intent';
import { createHash } from 'node:crypto';
import type { WebClient } from '@slack/web-api';

type Room = { id: string; name: string; capacity: number };
type Calendar = { busy?: { start: string; end: string }[]; errors?: unknown[] };
const minute = 60000;
const local = (ms: number) => new Date(ms + 480 * minute).toISOString().slice(0, 16).replace('T', ' ');
const usage = '未创建。请明确日期、时间和参会人，例如「@Gengar 明天下午帮我和 @同事 找半小时聊一下需求评审」。默认北京时间、30 分钟。';

export function meetingRequest(body: any, env = process.env) {
  const e = body.event;
  const bot = env.BOB_AGENT_BOT_USER_ID;
  if (!env.GENGAR_CALENDAR || !bot || !env.BOB_AGENT_USER_ID || !env.BOB_AGENT_TEAM_ID ||
      body.type !== 'event_callback' || body.team_id !== env.BOB_AGENT_TEAM_ID || body.is_ext_shared_channel ||
      e?.type !== 'app_mention' || e.bot_id || e.subtype || e.user !== env.BOB_AGENT_USER_ID ||
      !e.ts || !e.channel || typeof e.text !== 'string') return;
  const prefix = '<@' + bot + '>';
  const text = e.text.trim();
  if (text.startsWith(prefix)) return meetingIntent(text.slice(prefix.length));
}

export function parseMeeting(input: string, now = Date.now()) {
  const match = input.match(/^(今天|明天|后天|\d{4}-\d\d-\d\d)\s+([01]?\d|2[0-3]):([0-5]\d)(?:-([01]?\d|2[0-3]):([0-5]\d))?\s+(\d{1,3})\s*(?:分钟|min)\s+([^<>@\n]{1,100}?)\s+((?:<@[UW][A-Z0-9]+>\s*)+)$/i);
  if (!match) return;
  const [, day, h, m, eh, em, duration, title, mentions] = match;
  const offset = ['今天','明天','后天'].indexOf(day);
  const date = offset < 0 ? day : local(now + offset * 86400000).slice(0,10);
  const midnight = Date.parse(date + 'T00:00:00+08:00');
  const start = midnight + (+h * 60 + +m) * minute;
  const length = +duration * minute;
  const end = eh ? midnight + (+eh * 60 + +em) * minute : start + length;
  const users = Array.from(new Set(mentions.match(/[UW][A-Z0-9]+/g)));
  if (!Number.isFinite(start) || !local(start).startsWith(date) || start <= now || !length ||
      start + length > end || end > midnight + 86400000 || !title.trim() || !users.length || users.length > 29) return;
  return { start, end, length, title: title.trim(), users };
}

export function selectSlot(plan: {start:number;end:number;length:number}, people:string[], rooms:Room[], calendars:Record<string,Calendar>) {
  const available = rooms.filter(r => r.capacity >= people.length).sort((a,b) => a.capacity-b.capacity);
  for (let t = plan.start; t + plan.length <= plan.end; t += 15 * minute) {
    const free = (id:string) => {
      const c = calendars[id];
      return !c?.errors?.length && c?.busy?.every(b => Date.parse(b.end) <= t || Date.parse(b.start) >= t + plan.length);
    };
    if (!people.every(free)) continue;
    const room = available.find(r => free(r.id));
    if (room) return { room, start:t, end:t+plan.length };
  }
}

async function schedule(input:string, event:any, client:WebClient) {
  const plan = parseMeeting(input);
  if (!plan) return usage;
  const { owner, rooms, client_id, client_secret, refresh_token } = JSON.parse(process.env.GENGAR_CALENDAR!) as
    { owner:string; rooms:Room[]; client_id:string; client_secret:string; refresh_token:string };
  const emails = await Promise.all(plan.users.map(async user => {
    const u = (await client.users.info({ user })).user;
    return !u?.deleted && !u?.is_bot && u?.team_id === process.env.BOB_AGENT_TEAM_ID && u?.profile?.email?.toLowerCase();
  }));
  const guests = Array.from(new Set(emails.filter((s): s is string => !!s && s.endsWith('@moego.pet') && s !== owner)));
  if (guests.length !== plan.users.length) return '请只 @ 其他有 MoeGo 工作邮箱的同事，每人一次。';
  const auth = await fetch('https://oauth2.googleapis.com/token', {
    method:'POST', body:new URLSearchParams({client_id, client_secret, refresh_token, grant_type:'refresh_token'}),
    signal:AbortSignal.timeout(8000),
  });
  const token = (await auth.json()).access_token;
  if (!auth.ok || !token) throw Error('OAuth');
  const api = async (path:string, body?:unknown) => {
    const res = await fetch('https://www.googleapis.com/calendar/v3/' + path, {
      headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json' },
      method:body ? 'POST':'GET', body:JSON.stringify(body), signal:AbortSignal.timeout(10000),
    });
    if (!res.ok) throw Error('Calendar');
    return res.json();
  };
  const people = [owner,...guests];
  const { calendars } = await api('freeBusy', {
    timeMin:new Date(plan.start), timeMax:new Date(plan.end),
    items:[...people,...rooms.map(r=>r.id)].map(id=>({id})),
  });
  const slot = selectSlot(plan, people, rooms, calendars);
  if (!slot) return '无法确认所有人和合适的会议室都有空，未创建会议。请换个时间段或检查日历权限。';
  const id = createHash('sha256').update(event.channel + ':' + event.ts).digest('hex');
  const path = 'calendars/' + encodeURIComponent(owner) + '/events';
  const created = await api(path + '?sendUpdates=all', {
    id, summary:plan.title, location:slot.room.name,
    start:{dateTime:new Date(slot.start)}, end:{dateTime:new Date(slot.end)},
    attendees:[...guests.map(email=>({email})),{email:slot.room.id,resource:true}],
  });
  const latest = await api(path + '/' + created.id).catch(()=>created);
  const status = latest.attendees?.find((a:any)=>a.email === slot.room.id)?.responseStatus;
  const state = status === 'accepted' ? '已接受' : status === 'declined' ? '已拒绝，请更换会议室' : '待确认';
  return '已发邀请 · 北京时间 ' + local(slot.start) + '–' + local(slot.end).slice(11) +
    ' · ' + slot.room.name + '（' + state + '） ' + created.htmlLink;
}

export async function bookMeeting(input:string, event:any, client:WebClient) {
  const text = await schedule(input,event,client).catch(()=>'无法确认预约结果，请先查看工作日历，避免重复邀请。');
  await client.chat.postEphemeral({channel:event.channel,user:event.user,text});
}
