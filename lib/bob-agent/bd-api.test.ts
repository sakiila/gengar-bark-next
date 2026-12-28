import handler from '@/pages/api/gengar/bd';
import { claim, save, leased } from './bd-queue';
import { canShareShadowDraft } from '@/lib/slack/gengar-bolt';

const mockRead = jest.fn();
const mockPost = jest.fn();
const mockUpdate = jest.fn();
jest.mock('./bd-queue',()=>({claim:jest.fn(),save:jest.fn(),leased:jest.fn()}));
jest.mock('@/lib/slack/gengar-bolt',()=>({canShareShadowDraft:jest.fn()}));
jest.mock('./intake',()=>({getPilotConfig:()=>({team:'T1',user:'U1',botUser:'U2'})}));
jest.mock('@slack/web-api',()=>({WebClient:jest.fn().mockImplementation(()=>({
  conversations:{replies:mockRead},chat:{postMessage:mockPost,update:mockUpdate}
}))}));
const task = {owner:'U1',root:'1798396200.123456',ts:'1798396250.489599',channel:'C1',
  id:'C1-1798396250.489599',text:'<@U2> 帮我处理一下'};
const key = 'a'.repeat(48);
const before = process.env;
beforeEach(()=>{
  jest.clearAllMocks();
  jest.mocked(leased).mockResolvedValue(null);
  process.env = {...before, GENGAR_BD_KEY:key, SLACK_BOT_TOKEN:'test'};
  delete process.env.SLACK_USER_TOKEN;
  jest.mocked(claim).mockResolvedValue({...task,lease:'test'});
  jest.mocked(canShareShadowDraft).mockResolvedValue(true);
  mockPost.mockResolvedValue({ts:'1798396300.111111'});
  jest.mocked(save).mockResolvedValue(1);
});
afterEach(()=>{process.env=before;});
async function call(body:object, token=key) {
  const res:any={setHeader:jest.fn(),status:jest.fn().mockReturnThis(),end:jest.fn(),json:jest.fn()};
  await handler({method:'POST',headers:{authorization:'Bearer '+token},body} as any,res);
  return res;
}
test('rejects unauthenticated polls without consuming work',async()=>{
  expect((await call({action:'claim'},'wrong')).status).toHaveBeenCalledWith(401);
  expect(claim).not.toHaveBeenCalled();
});
test('checks access before reading Slack',async()=>{
  jest.mocked(canShareShadowDraft).mockResolvedValue(false);
  await call({action:'claim'});
  expect(mockRead).not.toHaveBeenCalled();
  expect(mockPost).not.toHaveBeenCalled();
});
test('reads root to classify the contextual command and reports only in that thread',async()=>{
  mockRead.mockResolvedValue({messages:[{ts:task.root,text:'MER-42 修复接口异常'},
    {ts:task.ts,user:'U1',text:task.text}]});
  const res = await call({action:'claim'});
  expect(res.json).toHaveBeenCalledWith({...task,lease:'test',ownerContext:''});
  jest.mocked(leased).mockResolvedValue({...task});
  const report={action:'report',lease:'test',id:task.id,issue:'BD-42',channel:'COTHER',state:'queued'};
  await call(report);
  expect(mockPost).toHaveBeenCalledWith(expect.objectContaining({channel:'C1',thread_ts:task.root,reply_broadcast:false}));
  jest.mocked(leased).mockResolvedValue({...task,reply:'1798396300.111111',state:'queued',issue:'BD-42'});
  await call({...report,state:'done'});
  expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({channel:'C1',ts:'1798396300.111111'}));
  expect(mockPost).toHaveBeenCalledTimes(1);
});
test('edited commands and stale leases never post',async()=>{
  mockRead.mockResolvedValue({messages:[{ts:task.root,text:'MER-42'}, {ts:task.ts,user:'U1',text:task.text,edited:{}}]});
  expect((await call({action:'claim'})).status).toHaveBeenCalledWith(204);
  expect((await call({action:'report',lease:'old',id:task.id,issue:'BD-42',state:'done'})).status).toHaveBeenCalledWith(409);
  expect(mockPost).not.toHaveBeenCalled();
});

test('preserves an owner-authored task when the coordinator cannot read the channel',async()=>{
  mockRead.mockResolvedValue({messages:[{ts:task.root,user:'U1',text:'检查研发环境'},
    {ts:'1798396210.123456',user:'U3',text:'other content'}, {ts:task.ts,user:'U1',text:task.text}]});
  const res=await call({action:'claim'});
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ownerContext:'检查研发环境'}));
});

test('updates the same reply only when the result changes', async()=>{
  jest.mocked(leased).mockResolvedValue({...task,reply:'1798396300.111111',issue:'BD-42'});
  const report={action:'report',lease:'test',id:task.id,issue:'BD-42',state:'executed',summary:'测试通过'};
  await call(report);
  await call(report);
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  expect(mockUpdate).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('测试通过')}));
  await call({...report,summary:'验证通过'});
  expect(mockUpdate).toHaveBeenCalledTimes(2);
  await call({...report,state:'waiting',summary:'<@U1> secret'});
  expect(JSON.stringify(mockUpdate.mock.calls)).not.toContain('secret');
});
