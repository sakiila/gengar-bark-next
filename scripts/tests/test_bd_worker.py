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
