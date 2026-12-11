#!/usr/bin/env python3
import getpass
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import urllib.request
from pathlib import Path

ORIGIN = 'https://vps.huyhanhmarketing.io.vn'
EXPECTED = 'AGENT_SHA256_PLACEHOLDER'
CONFIG = Path('/etc/jason-vps-agent')
PROGRAM = Path('/usr/local/lib/jason-vps-agent')
STATE = Path('/var/lib/jason-vps-agent')
UNIT = Path('/etc/systemd/system/jason-vps-agent.service')

def main():
    if os.geteuid() != 0:
        raise SystemExit('Chay bang sudo python3 /tmp/jason-vps-install.py')
    if platform.system() != 'Linux' or not shutil.which('systemctl'):
        raise SystemExit('Can Linux dung systemd')
    for path in (CONFIG, PROGRAM, STATE, UNIT):
        if path.exists():
            raise SystemExit('Da co ' + str(path) + '; dung de tranh ghi de. Kiem tra/backup truoc khi cap nhat.')
    print('May dich:', platform.node(), '|', platform.machine())
    node = input('Ma may (oracle/openclaw/hermes/n8n): ').strip()
    if node not in ('oracle', 'openclaw', 'hermes', 'n8n'):
        raise SystemExit('Ma may khong hop le')
    token = getpass.getpass('Khoa agent cua dung may nay (an khi nhap): ').strip()
    if not re.fullmatch(r'[a-f0-9]{64}', token):
        raise SystemExit('Khoa agent phai co 64 ky tu hex')
    if input('Cai agent tren may nay, khong restart ung dung. Nhap INSTALL de xac nhan: ').strip() != 'INSTALL':
        raise SystemExit('Da huy')
    with urllib.request.urlopen(ORIGIN+'/agent/agent.py', timeout=30) as result:
        code = result.read(200000)
    if hashlib.sha256(code).hexdigest() != EXPECTED:
        raise SystemExit('Ma agent khong khop checksum installer. Tai lai bo cai dung phien ban; chua cai gi.')
    compile(code, 'agent.py', 'exec')
    # Validate the per-node credential before modifying the VPS.
    req = urllib.request.Request(ORIGIN+'/agent/'+node+'/cycle', json.dumps({'probe': True}).encode(),
        {'Content-Type': 'application/json', 'Authorization': 'Bearer '+token})
    try:
        with urllib.request.urlopen(req, timeout=25) as response:
            checked = json.load(response)
        if not checked.get('ok'):
            raise ValueError()
    except Exception:
        raise SystemExit('Chua xac thuc duoc agent voi Cloudflare; chua cai gi. Kiem tra token, DNS va HTTPS.')
    for path in (CONFIG, PROGRAM, STATE):
        path.mkdir(mode=0o700, parents=True)
    (CONFIG/'config.json').write_text(json.dumps({'origin': ORIGIN, 'node_id': node, 'token': token}, indent=2)+'\n')
    (CONFIG/'services.json').write_text('{}\n')
    for path in CONFIG.iterdir(): path.chmod(0o600)
    (PROGRAM/'agent.py').write_bytes(code)
    (PROGRAM/'agent.py').chmod(0o700)
    UNIT.write_text('''[Unit]
Description=Huy Hanh VPS outbound management agent
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
User=root
ExecStart=/usr/bin/python3 /usr/local/lib/jason-vps-agent/agent.py
Restart=on-failure
RestartSec=15
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/jason-vps-agent
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
MemoryMax=160M
TasksMax=32
[Install]
WantedBy=multi-user.target
''')
    UNIT.chmod(0o644)
    subprocess.run(['systemctl', 'daemon-reload'], check=True)
    subprocess.run(['systemctl', 'enable', '--now', 'jason-vps-agent.service'], check=True)
    print('Da cai agent. Mac dinh chua cap quyen restart/log cho dich vu nao.')
    print('Kiem tra: sudo systemctl status jason-vps-agent --no-pager')
    print('Khai bao dich vu tai /etc/jason-vps-agent/services.json; khong can restart ung dung.')

if __name__ == '__main__':
    main()
