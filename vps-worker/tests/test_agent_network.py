"""Exercise installer + running-agent HTTP against an edge rejecting library UAs."""
import contextlib
import hashlib
import importlib.util
import io
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().parents[1]/'agent'/file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


installer = load('network_installer', 'install.py')
agent = load('network_agent', 'agent.py')


class AgentNetwork(unittest.TestCase):
    def setUp(self):
        self.code = b'# fixture agent\nprint("ready")\n'
        self.token = '1'*64
        self.seen, self.force_status = [], None
        test = self

        class Edge(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def handle_request(self):
                ua = self.headers.get('User-Agent', '')
                payload = self.rfile.read(int(self.headers.get('Content-Length', 0)))
                test.seen.append((self.command, self.path, ua, self.headers.get('Authorization'), payload))
                status = test.force_status or (403 if not ua or ua.startswith('Python-urllib') else 200)
                if self.command == 'POST' and self.headers.get('Authorization') != 'Bearer '+test.token:
                    status = 401
                data = test.code if self.command == 'GET' else b'{"ok":true,"ack":[]}'
                self.send_response(status)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = handle_request

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Edge)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.origin = 'http://127.0.0.1:'+str(self.server.server_port)
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.addCleanup(self.directory.cleanup)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def install(self, expected=None):
        with contextlib.ExitStack() as stack:
            for name in ('CONFIG', 'PROGRAM', 'STATE', 'UNIT'):
                stack.enter_context(patch.object(installer, name, self.root/name.lower()))
            stack.enter_context(patch.object(installer, 'ORIGIN', self.origin))
            stack.enter_context(patch.object(installer, 'EXPECTED', expected or hashlib.sha256(self.code).hexdigest()))
            stack.enter_context(patch.object(installer.os, 'geteuid', return_value=0))
            stack.enter_context(patch.object(installer.platform, 'system', return_value='Linux'))
            stack.enter_context(patch.object(installer.shutil, 'which', return_value='/usr/bin/systemctl'))
            stack.enter_context(patch.object(installer.getpass, 'getpass', return_value=self.token))
            stack.enter_context(patch('builtins.input', side_effect=['oracle', 'INSTALL']))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            run = stack.enter_context(patch.object(installer.subprocess, 'run'))
            installer.main()
            return run.call_args_list

    def test_installer_download_and_probe_survive_edge_without_weakening_checks(self):
        calls = self.install()
        self.assertEqual([(r[0], r[1]) for r in self.seen], [('GET', '/agent/agent.py'), ('POST', '/agent/oracle/cycle')])
        self.assertTrue(all(r[2].startswith('HuyHanh-VPS-Installer/') for r in self.seen))
        self.assertEqual(json.loads(self.seen[1][4]), {'probe': True})
        self.assertEqual((self.root/'program/agent.py').read_bytes(), self.code)
        config = self.root/'config/config.json'
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(config.read_text())['token'], self.token)
        self.assertEqual(json.loads((self.root/'config/services.json').read_text()), {})
        self.assertEqual(calls[-1].args[0], ['systemctl', 'enable', '--now', 'jason-vps-agent.service'])

    def test_checksum_mismatch_never_probes_or_writes(self):
        with self.assertRaises(SystemExit):
            self.install(expected='0'*64)
        self.assertEqual(len(self.seen), 1)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_http_block_explains_status_without_writes_or_token_disclosure(self):
        self.force_status = 403
        with self.assertRaises(SystemExit) as error:
            self.install()
        self.assertIn('HTTP 403', str(error.exception))
        self.assertNotIn(self.token, str(error.exception))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_running_agent_posts_authenticated_metrics_once_through_edge(self):
        result = agent.request({'origin': self.origin, 'node_id': 'oracle', 'token': self.token}, {'probe': True})
        self.assertTrue(result['ok'])
        self.assertEqual(len(self.seen), 1)
        self.assertTrue(self.seen[0][2].startswith('HuyHanh-VPS-Agent/'))
        self.assertEqual(self.seen[0][3], 'Bearer '+self.token)


if __name__ == '__main__':
    unittest.main()
