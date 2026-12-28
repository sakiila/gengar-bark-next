// Run from the project root with a Google Desktop OAuth client JSON path.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';

const {installed} = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const {client_id, client_secret} = installed;
const config = JSON.parse(readFileSync('.env.calendar.local','utf8').trim().match(/^GENGAR_CALENDAR='(.+)'$/)[1]);
const state = randomBytes(32).toString('hex');
const verifier = randomBytes(48).toString('base64url');
const server = createServer();
server.listen(0,'127.0.0.1');
await once(server,'listening');
const redirect_uri = 'http://127.0.0.1:' + server.address().port + '/';
const scope = ['calendar.events.owned','calendar.freebusy','calendar.events.freebusy']
  .map(s=>'https://www.googleapis.com/auth/'+s).join(' ');
const params = new URLSearchParams({client_id,redirect_uri,scope,state,response_type:'code',
  access_type:'offline',prompt:'consent',login_hint:config.owner,code_challenge_method:'S256',
  code_challenge:createHash('sha256').update(verifier).digest('base64url')});
console.log('Authorize the work account to set the GENGAR_CALENDAR secret in sakiila/gengar-bark-next:');
console.log('https://accounts.google.com/o/oauth2/v2/auth?' + params);
const code = await new Promise((resolve,reject)=>{
  const timer = setTimeout(()=>{server.close();reject(Error('Authorization timed out'));},300000);
  server.on('request',(req,res)=>{
    const query = new URL(req.url,redirect_uri).searchParams;
    if(query.get('state') !== state) return res.writeHead(400).end();
    clearTimeout(timer);
    res.end('Return to Terminal for the result.');
    server.close();
    if(!query.get('code')) reject(Error('Authorization cancelled'));
    else resolve(query.get('code'));
  });
});
const response = await fetch('https://oauth2.googleapis.com/token',{method:'POST',
  body:new URLSearchParams({client_id,client_secret,redirect_uri,code,code_verifier:verifier,grant_type:'authorization_code'})});
const {refresh_token,access_token} = await response.json();
if(!response.ok || !refresh_token) throw Error('No refresh token');
const check = await fetch('https://www.googleapis.com/calendar/v3/calendars/'+encodeURIComponent(config.owner)+'/events?maxResults=1&fields=summary,accessRole',{
  headers:{Authorization:'Bearer '+access_token}});
if(!check.ok || (await check.json()).accessRole !== 'owner') throw Error('Cannot access primary calendar');
const result = spawnSync('gh',['secret','set','GENGAR_CALENDAR','--repo','sakiila/gengar-bark-next'],{
  input:JSON.stringify({...config,client_id,client_secret,refresh_token}),stdio:['pipe','inherit','inherit']});
if(result.status !== 0) throw Error('GitHub secret update failed');
console.log('Calendar secret updated. Deploy the production workflow to activate.');
