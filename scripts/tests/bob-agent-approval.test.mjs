import assert from 'node:assert/strict';
import test from 'node:test';
import { executeApproval, prepareApprovalSnapshot } from '../bob-agent-approval.mjs';

const login = 'bob-fixture';
const head = 'a'.repeat(40);
const item = { repo: 'ExampleOrg/example', pr: '42', login, head, expires: Date.now() + 60000 };
const details = { state: 'open', head: { sha: head }, user: { login: 'another-author' } };
const matching = { state: 'APPROVED', user: { login }, commit_id: head };

function fixture(overrides = {}) {
  const requests = [];
  const api = async (method, endpoint, args) => {
    requests.push({ method, endpoint, args });
    if (method === 'POST') {
      if (overrides.postFailure) throw new Error('lost response');
      return matching;
    }
    if (endpoint === 'user') return { login: overrides.login ?? login };
    if (endpoint.includes('/reviews?')) return overrides.reviews?.() ?? [];
    return overrides.details ?? details;
  };
  return { api, requests };
}

test('preparing returns the current SHA without posting a review', async () => {
  const { api, requests } = fixture();
  assert.deepEqual(await executeApproval(item, 'prepare', login, api), { state: 'ready', login, head });
  assert.equal(requests.some(r => r.method === 'POST'), false);
});

test('preparing the new card reads the current commit and configured account without submitting', async () => {
  const { api, requests } = fixture();
  const url = 'https://github.com/ExampleOrg/example/pull/42/files';
  assert.deepEqual(await prepareApprovalSnapshot(url, { BOB_AGENT_GITHUB_LOGIN: login }, api), { url, head, login });
  assert.deepEqual(requests.map(r => r.method), ['GET', 'GET']);
});

test('only the submit phase posts Approve pinned to the confirmed SHA', async () => {
  const { api, requests } = fixture();
  assert.deepEqual(await executeApproval(item, 'submit', login, api), { state: 'approved' });
  assert.deepEqual(requests.filter(r => r.method === 'POST'), [
    { method: 'POST', endpoint: 'repos/ExampleOrg/example/pulls/42/reviews',
      args: ['-f', 'event=APPROVE', '-f', `commit_id=${head}`] },
  ]);
});

test('changed PR head and wrong GitHub account never post', async () => {
  const moved = fixture({ details: { ...details, head: { sha: 'b'.repeat(40) } } });
  const other = fixture({ login: 'someone-else' });
  assert.deepEqual(await executeApproval(item, 'submit', login, moved.api), { state: 'changed' });
  assert.deepEqual(await executeApproval(item, 'submit', login, other.api), { state: 'unavailable' });
  assert.equal([...moved.requests, ...other.requests].some(r => r.method === 'POST'), false);
});

test('existing approval and recovery checks do not post a second review', async () => {
  const { api, requests } = fixture({ reviews: () => [[matching]] });
  assert.deepEqual(await executeApproval(item, 'submit', login, api), { state: 'approved' });
  assert.deepEqual(await executeApproval(item, 'check', login, api), { state: 'approved' });
  assert.equal(requests.some(r => r.method === 'POST'), false);
});

test('an ambiguous submission reconciles by reading reviews without repeating the write', async () => {
  let reads = 0;
  const { api, requests } = fixture({ postFailure: true, reviews: () => ++reads === 1 ? [] : [[matching]] });
  assert.deepEqual(await executeApproval(item, 'submit', login, api), { state: 'approved' });
  assert.equal(requests.filter(r => r.method === 'POST').length, 1);
});
