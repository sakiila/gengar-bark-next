import importlib.util
from pathlib import Path
import sqlite3
import unittest
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location('bridge', Path(__file__).parents[1]/'bd-worker.py')
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class BridgeTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.worker = bridge.Worker(dict(url='https://example.org/api/gengar/bd', owner='U1', bot='U2',
            member='m', workspace='w', dev='d', coordinator='co', slack_host='example.slack.com'),self.db)
        self.task = dict(id='C1-1798396250.489599',channel='C1',ts='1798396250.489599',root='1798396200.123456',
                         owner='U1',text='<@U2> 帮我处理一下',lease='lease')
        self.worker.identity = Mock()
        self.worker.mc = Mock(return_value={'identifier':'BD-42'})

    def test_retry_after_lost_report(self):
        self.assertEqual(self.worker.submit(self.task),'BD-42')
        args, kw = self.worker.mc.call_args
        self.assertIn('co',args)
        self.assertIn('1798396200.123456',kw['body'])
        self.assertIn('U1',kw['body'])
        self.assertEqual(self.worker.submit(self.task),'BD-42')
        self.worker.mc.assert_called_once()

    def test_lost_create_response(self):
        self.worker.mc.side_effect = [TimeoutError(), {'issues':[]}]
        with self.assertRaises(TimeoutError):
            self.worker.submit(self.task)
        self.assertIsNone(self.worker.submit(self.task))
        self.assertEqual(self.worker.mc.call_args.args[1],'search')

    def test_reject_owner_swap(self):
        with self.assertRaises(ValueError):
            self.worker.submit(dict(self.task,owner='U9'))
        self.worker.mc.assert_not_called()

    def test_actual_routing(self):
        self.assertEqual(bridge.status({'status':'in_progress'}, [],'d'),'active')
        self.assertEqual(bridge.status({'status':'in_progress'}, [{'assignee_id':'d'}],'d'),'personal')
        self.assertEqual(bridge.status({'status':'done'}, [{'assignee_id':'d'}],'d'),'done')

    def test_review_outcomes(self):
        def check(text, children=None):
            run = dict(agent_id='bot', status='completed', result=dict(output=text))
            return bridge.outcome(dict(status='in_review'), children or [],
                                  dict(dev='dev', coordinator='bot'), [run])
        self.assertEqual(check('已派单'), ('review', ''))
        self.assertEqual(check('GENGAR_NEEDS_INPUT: 选择分支'), ('waiting', '选择分支'))
        self.assertEqual(check('GENGAR_RESULT: 测试通过'), ('executed', '测试通过'))
        self.assertEqual(check('GENGAR_RESULT: 测试通过', [dict(status='in_progress')]), ('review', ''))
        self.assertEqual(check('GENGAR_RESULT: secret=123'), ('review', ''))
        self.assertEqual(check('git version 2.54.0 exit code 0'), ('executed', 'git version 2.54.0（退出码 0）'))

    def test_cross_repo_gate(self):
        url = 'https://github.com/MoeGolibrary/moego-api-v3/pull/1186'
        task = dict(self.task, issue='BD-42')
        self.worker.call = Mock(return_value=task)
        self.worker.pr_info = Mock()
        checks = [{'name':'Invoke API Integration Test','status':'COMPLETED','conclusion':'SUCCESS'}]
        info = dict(headRefOid='a'*40, state='OPEN', statusCheckRollup=checks)
        self.worker.pr_info.return_value = info
        def report(expected, summary='已完成', parent='in_review'):
            self.worker.mc.side_effect = [
                dict(status=parent,id='uuid'), {'stages':[{'issues':[dict(identifier='BD-43',status='in_review')]}]},
                [dict(agent_id='co',status='completed',result=dict(output='GENGAR_RESULT: '+summary))],
                {'pull_requests':[]}, {'pull_requests':[dict(html_url=url)]}]
            self.worker.poll()
            got = self.worker.call.call_args.kwargs
            self.assertEqual(got['state'], expected)
            if expected in ('review','blocked'):
                self.assertEqual(got['summary'],'')
        report('review')
        external = dict(context='API Integration Test',state='PENDING')
        checks.append(external)
        report('review',parent='done')
        external['state']='FAILURE'
        report('blocked')
        external['state']='SUCCESS'
        report('executed')
        report('done',parent='done')
        checks.append(dict(name='Lint',status='COMPLETED',conclusion='CANCELLED'))
        report('blocked')
        self.worker.pr_info.side_effect = TimeoutError
        report('review')
        self.worker.pr_info.side_effect = None
        checks.pop()
        self.worker.pr_info.side_effect = [info,dict(info,statusCheckRollup=[dict(state='ERROR',context='other')])]
        report('blocked', '已完成 https://github.com/MoeGolibrary/moego-bff/pull/92')

    def test_no_pr_or_unavailable_link_data(self):
        self.worker.mc.return_value = {'pull_requests': []}
        self.assertIsNone(self.worker.delivery_gate('BD-42', [], 'git version 2.54.0'))
        self.worker.mc.return_value = {}
        self.assertEqual(self.worker.delivery_gate('BD-42', [], 'ok'), 'review')

    def test_ci_uses_current_head_and_requires_external_status(self):
        url = 'https://github.com/MoeGolibrary/moego-api-v3/pull/1186'
        def check(*checks):
            return bridge.ci_state(url, dict(headRefOid='a'*40, state='OPEN', statusCheckRollup=checks))
        passed = dict(context='API Integration Test',state='SUCCESS')
        self.assertEqual(check(), 'review')
        self.assertEqual(check(dict(name='Lint',status='COMPLETED',conclusion='SUCCESS')), 'review')
        self.assertEqual(check(passed,dict(name='test',status='IN_PROGRESS')), 'review')
        self.assertEqual(check(passed,dict(name='optional',status='COMPLETED',conclusion='SKIPPED')), None)
        self.assertEqual(check(dict(context='API Integration Test',state='ERROR')), 'blocked')
        self.assertEqual(bridge.ci_state(url,dict(statusCheckRollup=[passed])), 'review')
        self.assertEqual(bridge.ci_state(url,dict(state='CLOSED')), 'blocked')
