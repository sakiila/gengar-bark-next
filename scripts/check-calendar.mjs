// Read-only deployment check. Never log tokens, event details or email addresses.
const env = process.env;
if (!env.GENGAR_CALENDAR) {
  console.log('Calendar scheduling disabled');
  process.exit(0);
}
let stage = 'configuration';
try {
  const { owner, client_id, client_secret, refresh_token, rooms } = JSON.parse(env.GENGAR_CALENDAR);
  async function request(url, options) {
    const response = await fetch(url, {...options, signal:AbortSignal.timeout(12000)});
    if (!response.ok) throw Error();
    return response.json();
  }
  const slack = method => request('https://slack.com/api/' + method, {
    headers:{Authorization:'Bearer ' + env.SLACK_BOT_TOKEN}
  });
  stage = 'Slack bot and team identity';
  const bot = await slack('auth.test');
  if (!bot.ok || bot.user_id !== env.BOB_AGENT_BOT_USER_ID || bot.team_id !== env.BOB_AGENT_TEAM_ID) throw Error();
  stage = 'Slack owner email';
  const profile = await slack('users.info?user=' + encodeURIComponent(env.BOB_AGENT_USER_ID));
  if (!profile.ok || profile.user?.profile?.email?.toLowerCase() !== owner) throw Error();
  stage = 'Google token refresh';
  const token = await request('https://oauth2.googleapis.com/token', {
    method:'POST', body:new URLSearchParams({client_id,client_secret,refresh_token,grant_type:'refresh_token'})
  });
  stage = 'Calendar availability';
  const items = [owner,...rooms.map(room=>room.id)].map(id=>({id}));
  const {calendars} = await request('https://www.googleapis.com/calendar/v3/freeBusy',{
    method:'POST',headers:{Authorization:'Bearer '+token.access_token,'Content-Type':'application/json'},
    body:JSON.stringify({items,timeMin:new Date(),timeMax:new Date(Date.now()+3600000)})
  });
  const count = items.filter(({id})=>Array.isArray(calendars[id]?.busy) && !calendars[id].errors?.length).length;
  console.log('Calendar check: Slack identities verified, available calendars ' + count + '/' + items.length);
  if(count !== items.length) throw Error();
} catch {
  console.error('Calendar check failed at ' + stage);
  process.exitCode = 1;
}
