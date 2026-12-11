#!/usr/bin/env python3
"""Provision one dedicated browser-SSH login. Never changes the existing SSH port or global auth."""
import getpass
import json
import os
import platform
import pwd
import re
import shutil
import stat
import subprocess
import tempfile
import time
from pathlib import Path

VERSION = '1.0.0'
STATE = Path('/etc/huyhanh-web-ssh')
UNIT = Path('/etc/systemd/system/huyhanh-web-ssh-tunnel.service')
SUDOERS = Path('/etc/sudoers.d/huyhanh-web-ssh')


def run(args, capture=False):
    return subprocess.run(args, check=True, text=True, capture_output=capture,
                          env={**os.environ, 'DEBIAN_FRONTEND': 'noninteractive'})


def validate_login(login):
    if not re.fullmatch(r'[a-z_][a-z0-9_.-]{0,31}', login) or login in ('root', 'ubuntu', 'daemon', 'nobody'):
        raise ValueError('Can tai khoan rieng, trung phan truoc @ cua email Access; khong dung root/ubuntu.')
    return login


def authorized_ca(login, ca):
    validate_login(login)
    if '\n' in ca.strip() or '\r' in ca.strip():
        raise ValueError('CA public key phai nam tren mot dong')
    parts = ca.strip().split()
    if len(parts) < 2 or parts[0] not in ('ecdsa-sha2-nistp256', 'ssh-ed25519', 'ssh-rsa') or not re.fullmatch(r'[A-Za-z0-9+/=]+', parts[1]):
        raise ValueError('CA public key khong hop le')
    return 'cert-authority,principals="'+login+'",no-agent-forwarding,no-port-forwarding,no-X11-forwarding '+parts[0]+' '+parts[1]+' huyhanh-browser-ssh\n'


def new_file(path, content, mode=0o600, uid=0, gid=0):
    # Refuse symlinks and pre-existing files rather than overwriting unknown credentials.
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(descriptor, 'wb' if isinstance(content, bytes) else 'w') as stream:
        stream.write(content)
        stream.flush()
        os.fchmod(stream.fileno(), mode)
        os.fchown(stream.fileno(), uid, gid)


def tunnel_unit(binary):
    if not re.fullmatch(r'/[A-Za-z0-9_./-]+', binary):
        raise ValueError('Duong dan cloudflared khong hop le')
    return f'''[Unit]
Description=Huy Hanh browser SSH Cloudflare Tunnel
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=root
ExecStart={binary} --no-autoupdate tunnel --protocol http2 --loglevel warn run --token-file {STATE}/tunnel.token
Restart=on-failure
RestartSec=10
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
MemoryMax=192M
TasksMax=64
[Install]
WantedBy=multi-user.target
'''


def ensure_cloudflared():
    binary = shutil.which('cloudflared', path='/usr/bin:/usr/local/bin')
    if not binary:
        key = Path('/usr/share/keyrings/cloudflare-main.gpg')
        source = Path('/etc/apt/sources.list.d/cloudflared.list')
        line = 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main\n'
        if source.exists() and source.read_text().strip() != line.strip():
            raise ValueError('Da co apt source cloudflared khac; dung de kiem tra truoc.')
        key.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        if not key.exists():
            with tempfile.TemporaryDirectory() as tmp:
                fetched = Path(tmp)/'cloudflare.gpg'
                run(['curl', '-fsSL', '--proto', '=https', 'https://pkg.cloudflare.com/cloudflare-main.gpg', '-o', str(fetched)])
                new_file(key, fetched.read_bytes(), 0o644)
        if not source.exists():
            new_file(source, line, 0o644)
        run(['apt-get', 'update', '-o', 'Dir::Etc::sourcelist=sources.list.d/cloudflared.list', '-o', 'Dir::Etc::sourceparts=-', '-o', 'APT::Get::List-Cleanup=0'])
        run(['apt-get', 'install', '-y', '--no-install-recommends', 'cloudflared'])
        binary = shutil.which('cloudflared', path='/usr/bin:/usr/local/bin')
    if not binary:
        raise ValueError('Chua tim thay cloudflared')
    info = Path(binary).stat()
    if info.st_uid != 0 or info.st_mode & 0o022:
        raise ValueError('cloudflared phai do root so huu va khong cho group/other ghi')
    if '--token-file' not in run([binary, 'tunnel', 'run', '--help'], capture=True).stdout:
        raise ValueError('cloudflared chua ho tro token-file; can cap nhat ban chinh thuc')
    return binary


def main():
    if os.geteuid() != 0 or platform.system() != 'Linux':
        raise ValueError('Chay bang sudo python3 tren VPS Linux')
    for command in ('curl', 'systemctl', 'useradd', 'visudo', 'ssh-keygen'):
        if not shutil.which(command, path='/usr/bin:/usr/sbin:/bin:/sbin'):
            raise ValueError('Thieu chuong trinh: '+command)
    for path in (STATE, UNIT, SUDOERS):
        if path.exists() or path.is_symlink():
            raise ValueError('Da co '+str(path)+'; dung de tranh ghi de. Kiem tra backup truoc.')
    print('Browser SSH installer:', VERSION, '| May:', platform.node(), '|', platform.machine())
    login = validate_login(input('Tai khoan Unix (trung phan truoc @ cua email Access): ').strip())
    if any(user.pw_name == login for user in pwd.getpwall()):
        raise ValueError('Tai khoan da ton tai; khong ghi de authorized_keys hay quyen sudo cua user cu.')
    if (Path('/home')/login).exists():
        raise ValueError('Thu muc home da ton tai; dung de tranh dung lai du lieu cu.')
    ca = input('CA public key cua dung Access application: ').strip()
    auth = authorized_ca(login, ca)
    token = getpass.getpass('Tunnel token cua dung VPS nay (an khi nhap): ').strip()
    if not re.fullmatch(r'eyJ[A-Za-z0-9_+/=-]{97,3000}', token):
        raise ValueError('Tunnel token khong hop le')
    if input('Cap SSH + sudo cho tai khoan rieng tren may nay. Nhap INSTALL SSH: ').strip() != 'INSTALL SSH':
        raise ValueError('Da huy')
    # All checks below occur before creating the login or granting sudo.
    sshd = '/usr/sbin/sshd'
    run([sshd, '-t'])
    settings = dict(line.split(None, 1) for line in run([sshd, '-T'], capture=True).stdout.splitlines())
    if settings.get('pubkeyauthentication') != 'yes' or settings.get('usepam') != 'yes':
        raise ValueError('Can PubkeyAuthentication yes va UsePAM yes; chua thay doi SSH hien tai.')
    if any(key in settings for key in ('allowusers', 'allowgroups', 'denyusers', 'denygroups')):
        raise ValueError('SSH co allowlist user/group; can bo sung tai khoan rieng sau khi review.')
    if settings.get('authorizedkeysfile', '').split()[0] != '.ssh/authorized_keys':
        raise ValueError('SSH dung AuthorizedKeysFile rieng; can review truoc khi cai.')
    with tempfile.TemporaryDirectory() as tmp:
        public = Path(tmp)/'ca.pub'
        public.write_text(' '.join(ca.split()[:2])+'\n')
        run(['ssh-keygen', '-lf', str(public)], capture=True)
        sudo = Path(tmp)/'sudoers'
        sudo.write_text(login+' ALL=(ALL:ALL) NOPASSWD: ALL\n')
        run(['visudo', '-cf', str(sudo)], capture=True)
    binary = ensure_cloudflared()
    backup = Path('/var/backups/huyhanh-web-ssh')/time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())
    backup.mkdir(mode=0o700, parents=True, exist_ok=False)
    shutil.copy2('/etc/ssh/sshd_config', backup/'sshd_config')
    if Path('/etc/ssh/sshd_config.d').exists():
        shutil.copytree('/etc/ssh/sshd_config.d', backup/'sshd_config.d')
    STATE.mkdir(mode=0o700)
    new_file(STATE/'tunnel.token', token+'\n')
    new_file(STATE/'ca.pub', ' '.join(ca.split()[:2])+'\n', 0o644)
    run(['useradd', '--create-home', '--shell', '/bin/bash', login])
    user = pwd.getpwnam(login)
    home = Path(user.pw_dir)
    ssh = home/'.ssh'
    ssh.mkdir(mode=0o700)
    os.chown(ssh, user.pw_uid, user.pw_gid)
    new_file(ssh/'authorized_keys', auth, 0o600, user.pw_uid, user.pw_gid)
    # Existing SSH configuration and root/ubuntu login remain untouched.
    new_file(SUDOERS, login+' ALL=(ALL:ALL) NOPASSWD: ALL\n', 0o440)
    run(['visudo', '-c'], capture=True)
    new_file(UNIT, tunnel_unit(binary), 0o644)
    new_file(STATE/'setup.json', json.dumps({'login':login,'port':int(settings['port']),'backup':str(backup),'version':VERSION})+'\n')
    run(['systemctl', 'daemon-reload'])
    run(['systemctl', 'enable', '--now', UNIT.name])
    print('Da cai Browser SSH. SSH hien tai khong doi cong, khong reload/restart sshd.')
    print('Login:', login, '| Tunnel dich SSH: localhost:'+settings['port'])
    print('Backup:', backup)
    print('Kiem tra: systemctl is-active '+UNIT.name)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, subprocess.CalledProcessError, OSError) as error:
        # No token is ever placed in a subprocess argument or printed.
        print('Cai Browser SSH chua hoan tat:', str(error))
        raise SystemExit(1)
