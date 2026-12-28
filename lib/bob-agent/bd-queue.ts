import { randomUUID } from 'node:crypto';
import { redis } from '@/lib/upstash/upstash';
import type { Source } from './bd-command';

const prefix = 'gengar:bd:v1:';
const due = prefix + 'due';
export type Task = Source & { summaryHash?: string; issue?: string; issueId?: string; state?: string; reply?: string; lease?: string };

export async function enqueue(source: Source) {
  return redis.eval(`
    if redis.call('SET',KEYS[1],ARGV[1],'NX','EX',604800) then
      redis.call('ZADD',KEYS[2],ARGV[2],ARGV[3])
      return 1
    end
    return 0`, [prefix + source.id, due], [JSON.stringify(source), Date.now(), source.id]);
}

export async function claim(): Promise<Task | null> {
  const lease = randomUUID();
  const raw = await redis.eval<string[], Task | string | null>(`
    local ids = redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,20)
    for _,id in ipairs(ids) do
      local value = redis.call('GET',ARGV[2]..id)
      if value then
        redis.call('ZADD',KEYS[1],ARGV[3],id)
        redis.call('SET',ARGV[2]..id..':lease',ARGV[4],'EX',180)
        return value
      end
      redis.call('ZREM',KEYS[1],id)
    end
    return nil`, [due], [String(Date.now()), prefix, String(Date.now()+180000), lease]);
  return raw ? { ...(typeof raw === 'string' ? JSON.parse(raw) : raw), lease } : null;
}

export async function leased(id: string, lease: string) {
  if (!lease || await redis.get(prefix + id + ':lease') !== lease) return null;
  return redis.get<Task>(prefix + id);
}

export async function save(task: Task, lease: string, done: boolean) {
  const key = prefix + task.id;
  return redis.eval(`
    if redis.call('GET',KEYS[2]) ~= ARGV[1] then return 0 end
    redis.call('DEL',KEYS[2])
    if ARGV[2]=='1' then
      redis.call('ZREM',KEYS[3],ARGV[3])
      redis.call('SET',KEYS[1],'done','EX',604800)
    else
      redis.call('SET',KEYS[1],ARGV[4],'KEEPTTL')
      redis.call('ZADD',KEYS[3],ARGV[5],ARGV[3])
    end
    return 1`, [key,key+':lease',due], [lease,done?'1':'0',task.id,JSON.stringify(task),Date.now()+60000]);
}
