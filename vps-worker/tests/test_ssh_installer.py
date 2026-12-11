import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('ssh_installer', Path(__file__).resolve().parents[1]/'ssh/install.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class SSHProvisionSafety(unittest.TestCase):
    def test_rejects_privileged_existing_names_and_config_injection(self):
        for login in ['root','ubuntu','nobody','user\nALL=(ALL) ALL','user;id','-bad','a"b']:
            with self.assertRaises(ValueError):
                installer.validate_login(login)
        self.assertEqual(installer.validate_login('owner.name'), 'owner.name')

    def test_ca_is_scoped_to_one_principal_and_forbids_forwarding(self):
        value = installer.authorized_ca('owner.name','ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIfixture== comment')
        self.assertIn('principals="owner.name"',value)
        for option in ['cert-authority','no-agent-forwarding','no-port-forwarding','no-X11-forwarding']:
            self.assertIn(option,value)
        for key in ['bad key','ssh-rsa AAAA\ncommand="bad"','ssh-rsa invalid;key']:
            with self.assertRaises(ValueError):
                installer.authorized_ca('owner.name',key)

    def test_secrets_file_has_private_mode_and_never_overwrites_or_follows_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'secret'
            installer.new_file(path, 'fixture-token', 0o600, os.geteuid(), os.getegid())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                installer.new_file(path, 'overwrite', uid=os.geteuid(), gid=os.getegid())
            link = Path(directory)/'link'
            link.symlink_to(path)
            with self.assertRaises(FileExistsError):
                installer.new_file(link, 'overwrite', uid=os.geteuid(), gid=os.getegid())
            self.assertEqual(path.read_text(), 'fixture-token')

    def test_tunnel_service_uses_private_token_file_not_credential_in_process_arguments(self):
        unit = installer.tunnel_unit('/usr/bin/cloudflared')
        self.assertIn('--token-file /etc/huyhanh-web-ssh/tunnel.token',unit)
        self.assertNotIn('--token ',unit)
        self.assertIn('ProtectHome=true',unit)
        with self.assertRaises(ValueError):
            installer.tunnel_unit('/usr/bin/cloudflared\nExecStart=/bin/sh')


if __name__ == '__main__':
    unittest.main()
