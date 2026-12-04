import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function githubClient(env) {
  async function run(method, endpoint, args) {
    const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', '--method', method, endpoint, ...args],
      { env: { HOME: env.HOME, PATH: env.PATH, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
        timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  return run;
}

export async function prepareApprovalSnapshot(url, env, api = githubClient(env)) {
  if (typeof url !== 'string') return undefined;
  const target = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*)\/pull\/([1-9]\d{0,9})\/files$/.exec(url);
  const login = env.BOB_AGENT_GITHUB_LOGIN?.toLowerCase();
  if (!target || !login || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(login)) return undefined;
  const approval = await executeApproval({ repo: target[1], pr: target[2] }, 'prepare', login, api);
  return approval.state === 'ready' ? { url, head: approval.head, login } : undefined;
}

export async function executeApproval(item, phase, login, api, now = Date.now()) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(item.repo) ||
      !/^[1-9]\d{0,9}$/.test(item.pr) || !['prepare', 'submit', 'check'].includes(phase)) {
    return { state: 'unavailable' };
  }
  const path = `repos/${item.repo}/pulls/${item.pr}`;
  const reviews = path + '/reviews';
  const matches = (review) => review?.state === 'APPROVED' && review.commit_id === item.head &&
    review.user?.login?.toLowerCase() === login;
  const alreadyApproved = async () => {
    const pages = await api('GET', reviews + '?per_page=100', ['--paginate', '--slurp']);
    const mine = pages.flat().filter(review => review.commit_id === item.head &&
      review.user?.login?.toLowerCase() === login && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state));
    return matches(mine.at(-1));
  };

  try {
    const identity = await api('GET', 'user', []);
    if (identity?.login?.toLowerCase() !== login || (phase !== 'prepare' && item.login !== login)) {
      return { state: phase === 'check' ? 'unknown' : 'unavailable' };
    }
    if (phase === 'check') return { state: await alreadyApproved() ? 'approved' : 'unknown' };
    if (phase === 'submit' && (!Number.isFinite(item.expires) || item.expires <= now)) return { state: 'expired' };

    const current = await api('GET', path, []);
    const head = current?.head?.sha;
    if (current?.state !== 'open' || current.draft || current.user?.login?.toLowerCase() === login) {
      return { state: 'cannotApprove' };
    }
    if (typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head)) return { state: 'unavailable' };
    if (phase === 'prepare') return { state: 'ready', login, head };
    if (head !== item.head) return { state: 'changed' };
    if (await alreadyApproved()) return { state: 'approved' };
    const latest = await api('GET', path, []);
    if (latest?.head?.sha !== item.head) return { state: 'changed' };
    if (latest?.state !== 'open' || latest.draft) return { state: 'cannotApprove' };
    if (item.expires <= Date.now()) return { state: 'expired' };

    try {
      const posted = await api('POST', reviews, ['-f', 'event=APPROVE', '-f', `commit_id=${item.head}`]);
      if (matches(posted)) return { state: 'approved' };
    } catch {
      // A lost response does not tell us whether GitHub recorded the review.
    }
    return { state: await alreadyApproved().catch(() => false) ? 'approved' : 'unknown' };
  } catch {
    return { state: phase === 'check' ? 'unknown' : 'unavailable' };
  }
}

export function startApprovalPolling(call, env) {
  const login = env.BOB_AGENT_GITHUB_LOGIN?.toLowerCase();
  if (!login || !/^[a-z0-9][a-z0-9-]{0,38}$/.test(login)) return;
  const api = githubClient(env);
  let busy = false;
  const check = async () => {
    if (busy) return;
    busy = true;
    try {
      const response = await call({ action: 'claim-approval', login }, 8000);
      if (response.status === 204 || response.status === 400 || response.status === 404) return;
      if (!response.ok) throw new Error('Could not claim approval');
      const { item, phase, lease } = await response.json();
      const result = await executeApproval(item, phase, login, api);
      const completed = await call({ action: 'finish-approval', id: item.id, lease, result }, 16000);
      if (!completed.ok) throw new Error('Could not record approval');
      console.log(`[bob-agent] Approval ${phase}: ${result.state}`);
    } catch {
      console.warn('[bob-agent] Approval request could not finish');
    } finally {
      busy = false;
    }
  };
  setInterval(check, 5000).unref();
}
