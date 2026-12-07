import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repoName = /^[a-z\d][a-z\d-]*\/[a-z\d_][a-z\d_.-]*$/i;
const editablePath = /^(?:[a-z\d_][\w.-]*\/)*[a-z\d_][\w.-]*\.[a-z\d]+$/i;
const repoFileTypes = new Set(['go', 'java', 'kt', 'ts', 'tsx', 'js', 'jsx', 'py', 'proto', 'rs', 'sql', 'md', 'txt', 'json', 'css', 'html']);

function outcome(reply, repairPrUrl) {
  return { status: 'draft', findings: reply, reply, repairPrUrl };
}

async function writeEdit(directory, { path, content }) {
  if (!editablePath.test(path) || !repoFileTypes.has(path.split('.').at(-1)) ||
      typeof content !== 'string' || Buffer.byteLength(content) > 64000 || content.includes('\0')) {
    throw new Error('Unsupported repair file');
  }
  const parts = path.split('/');
  const filename = parts.pop();
  let parent = directory;
  for (const part of parts) {
    parent = join(parent, part);
    await mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(parent)).isDirectory()) throw new Error('Repair path is outside regular directories');
  }
  const file = join(parent, filename);
  const existing = await lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (existing && !existing.isFile()) throw new Error('Repair target is not a regular file');
  await writeFile(file, content);
}

export async function repairToDraft(job, env, generateEdits) {
  const repo = env.BOB_AGENT_REPAIR_REPO;
  const login = env.BOB_AGENT_GITHUB_LOGIN;
  if (!job.shadow || !repoName.test(repo ?? '') || job.repair.repo !== repo || !login) {
    return outcome('现在还不能在这个仓库开 PR。');
  }
  const separator = job.text.search(/[:：]/);
  const requestRepo = separator >= 0 ? job.text.slice(0, separator).trim() : '';
  const request = separator >= 0 ? job.text.slice(separator + 1).trim() : '';
  if (requestRepo !== repo || !request) {
    return outcome(`发我「帮我开个 PR ${repo}：要改什么」，我就可以开 Draft PR。`);
  }

  const envForGit = { HOME: env.HOME, PATH: env.PATH, SSH_AUTH_SOCK: env.SSH_AUTH_SOCK,
    GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' };
  const run = async (program, args) => (await exec(program, args, {
    env: envForGit, timeout: 25000, maxBuffer: 2 * 1024 * 1024,
  })).stdout.trim();
  const api = async (method, path, args = []) => JSON.parse(await run('gh',
    ['api', '--hostname', 'github.com', '--method', method, path, ...args]));
  const [viewer, metadata] = await Promise.all([api('GET', 'user'), api('GET', `repos/${repo}`)]);
  if (viewer.login !== login || metadata.full_name !== repo || !metadata.private ||
      !metadata.permissions?.push || !/^[\w.-]+$/.test(metadata.default_branch ?? '')) {
    return outcome('GitHub 账号或测试仓库权限不匹配，这次没开 PR。');
  }

  const base = metadata.default_branch;
  const branch = `codex/gengar-repair-${createHash('sha256').update(job.id).digest('hex').slice(0, 20)}`;
  const remote = `ssh://git@github.com/${repo}.git`;
  const pulls = `repos/${repo}/pulls`;
  const checkedDraft = (pr) => pr?.draft === true && pr.head?.ref === branch &&
    pr.head?.repo?.full_name === repo && pr.base?.repo?.full_name === repo && pr.base?.ref === base &&
    pr.html_url === `https://github.com/${repo}/pull/${pr.number}`;
  const findPr = async () => {
    const query = new URLSearchParams({ state: 'all', head: `${repo.split('/')[0]}:${branch}` });
    return (await api('GET', `${pulls}?${query}`)).find(pr => pr.head?.ref === branch && pr.head?.repo?.full_name === repo);
  };
  const done = (pr) => checkedDraft(pr) ? outcome('Draft PR 开好了。', pr.html_url) :
    outcome('找到了这次请求关联的 PR，但没能确认它是 Draft PR。');
  const previous = await findPr();
  if (previous) return done(previous);

  const scratch = await mkdtemp(join(tmpdir(), 'gengar-repair-'));
  const checkout = join(scratch, 'checkout');
  const git = (args) => run('git', ['-c', 'core.hooksPath=/dev/null', '-C', checkout, ...args]);
  try {
    let title = 'Gengar test repair';
    const ref = `refs/heads/${branch}`;
    const existingBranch = await run('git', ['ls-remote', remote, ref]);
    if (!existingBranch) {
      await run('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '--depth=1', '--branch', base, '--', remote, checkout]);
      const revision = await git(['rev-parse', 'HEAD']);
      const changes = await generateEdits(request, checkout, revision);
      if (!changes.edits.length) return outcome('这次没找到可以提交的改动。可以再给我具体文件或预期行为。');
      title = changes.title.trim();
      if (!title || title.length > 100 || /[@\r\n]/.test(title)) throw new Error('Invalid repair title');
      for (const edit of changes.edits) await writeEdit(checkout, edit);
      await git(['add', '--', ...changes.edits.map(edit => edit.path)]);
      if (!await git(['diff', '--cached', '--name-only'])) return outcome('文件已经符合要求，这次没有需要开的 PR。');
      await git(['diff', '--cached', '--check']);
      await git(['-c', `user.name=${login}`, '-c', `user.email=${viewer.id}+${login}@users.noreply.github.com`,
        '-c', 'commit.gpgsign=false', 'commit', '-m', title]);
      try {
        await git(['push', remote, `HEAD:${ref}`]);
      } catch (error) {
        if (!await run('git', ['ls-remote', remote, ref])) throw error;
      }
    }
    try {
      const created = await api('POST', pulls, ['-f', `title=${title}`, '-f', `head=${branch}`, '-f', `base=${base}`,
        '-F', 'draft=true', '-f', 'body=Created by Gengar. The diff passed git diff --check.']);
      return done(created);
    } catch (error) {
      const recovered = await findPr();
      if (!recovered) throw error;
      return done(recovered);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
