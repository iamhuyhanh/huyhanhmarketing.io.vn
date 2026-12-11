import importlib.util
import json
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('agent', Path(__file__).resolve().parents[1]/'agent/agent.py')
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)


class AgentSafety(unittest.TestCase):
    def test_default_restart_and_log_denied(self):
        with patch.object(agent, 'local_services', return_value={'n8n': {'type': 'docker', 'name': 'n8n'}}), patch.object(agent, 'execute') as execute:
            for action in ('logs', 'restart'):
                with self.assertRaises(ValueError):
                    agent.perform({'expires': time.time()+60, 'action': action, 'service': 'n8n'})
            execute.assert_not_called()

    def test_expired_job_never_runs(self):
        with patch.object(agent, 'execute') as execute:
            with self.assertRaises(ValueError):
                agent.perform({'expires': 0, 'action': 'restart', 'service': 'n8n'})
            execute.assert_not_called()

    def test_arbitrary_commands_and_traversal_denied(self):
        for action, service in [('shell', 'n8n'), ('restart', '../../etc/passwd'), ('restart', 'n8n;id')]:
            with self.assertRaises(ValueError):
                agent.perform({'expires': time.time()+60, 'action': action, 'service': service})

    def test_duplicate_delivery_never_executes_twice(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, 'perform', return_value='ok') as execute:
            db = agent.journal(Path(directory)/'test.sqlite')
            job = {'id': str(uuid.uuid4())}
            agent.run_job(db, job)
            agent.run_job(db, job)
            execute.assert_called_once()
            db.close()

    def test_crash_after_claim_is_not_replayed(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, 'perform') as execute:
            path = Path(directory)/'test.sqlite'
            db = agent.journal(path)
            identifier = str(uuid.uuid4())
            db.execute('INSERT INTO jobs(id,started,message) VALUES(?,?,?)', (identifier, int(time.time()), 'unknown'))
            db.commit()
            db.close()
            reopened = agent.journal(path)
            agent.run_job(reopened, {'id': identifier})
            execute.assert_not_called()
            reopened.close()

    def test_timeout_not_replayed(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, 'perform', side_effect=subprocess.TimeoutExpired('systemctl', 40)) as execute:
            db = agent.journal(Path(directory)/'test.sqlite')
            job = {'id': str(uuid.uuid4())}
            agent.run_job(db, job)
            agent.run_job(db, job)
            execute.assert_called_once()
            self.assertIn('chua ro', db.execute('SELECT message FROM jobs').fetchone()[0])
            db.close()

    def test_allowlist_rejects_option_name(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'services.json'
            path.write_text(json.dumps({'n8n': {'type': 'docker', 'name': '--privileged'}}))
            with patch.object(agent, 'SERVICES', path), self.assertRaises(ValueError):
                agent.local_services()

    def test_secret_redaction(self):
        value = agent.redact('token=abc123 password="secret" Authorization: Bearer abc.def')
        for secret in ('abc123', 'secret', 'abc.def'):
            self.assertNotIn(secret, value)


if __name__ == '__main__':
    unittest.main()
