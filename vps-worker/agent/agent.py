#!/usr/bin/env python3
"""Outbound-only VPS agent. All execution is constrained by root-owned local service config."""
import hashlib
import json
import math
import os
import platform
import re
import shutil
import sqlite3
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

VERSION = '2.0.1'
USER_AGENT = 'HuyHanh-VPS-Agent/' + VERSION
CONFIG = Path('/etc/jason-vps-agent/config.json')
SERVICES = Path('/etc/jason-vps-agent/services.json')
STATE = Path('/var/lib/jason-vps-agent')
SLUG = re.compile(r'[a-z0-9][a-z0-9_-]{0,47}\Z')
NAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,127}\Z')


def local_services():
    data = json.loads(SERVICES.read_text())
    for key, service in data.items():
        if not SLUG.fullmatch(key) or service.get('type') not in ('docker', 'systemd') or not NAME.fullmatch(service.get('name', '')):
            raise ValueError('Cau hinh dich vu khong hop le')
    if len(data) > 40:
        raise ValueError('Qua nhieu dich vu')
    return data


def execute(args, timeout=15):
    program = shutil.which(args[0], path='/usr/bin:/usr/sbin:/bin:/sbin:/usr/local/bin')
    if not program:
        raise ValueError('Thieu chuong trinh: ' + args[0])
    return subprocess.run([program] + args[1:], capture_output=True, text=True, timeout=timeout,
                          env={'PATH': '/usr/bin:/usr/sbin:/bin:/sbin', 'LANG': 'C.UTF-8'})


def service_state(service):
    if service['type'] == 'docker':
        result = execute(['docker', 'inspect', '--format', '{{.State.Status}}', service['name']])
    else:
        result = execute(['systemctl', 'is-active', '--', service['name']])
    return result.stdout.strip()[:40] or 'unavailable'


def service_list():
    output = []
    for key, service in local_services().items():
        try:
            state = service_state(service)
        except Exception:
            state = 'unavailable'
        output.append(dict(id=key, name=service['name'], type=service['type'], state=state,
                           restart_allowed=service.get('restart_allowed') is True,
                           logs_allowed=service.get('logs_allowed') is True))
    return output


def redact(text):
    text = re.sub(r'(?i)(bearer\s+)[A-Za-z0-9._~+/=-]+', r'\1[REDACTED]', text)
    text = re.sub(r'(?i)([\"\x27]?(?:api[_-]?key|token|password|secret|authorization)[\"\x27]?\s*[:=]\s*[\"\x27]?)[^\s,\"\x27}]+', r'\1[REDACTED]', text)
    text = re.sub(r'\b\d{6,14}:[A-Za-z0-9_-]{20,}\b', '[TELEGRAM_TOKEN]', text)
    text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', text)
    return text[-10000:]


def perform(job):
    if not isinstance(job.get('expires'), (int, float)) or not math.isfinite(job['expires']) or job['expires'] <= time.time():
        raise ValueError('Lenh da het han, chua thuc thi')
    action, key = job.get('action'), job.get('service')
    if action not in ('restart', 'logs') or not isinstance(key, str) or not SLUG.fullmatch(key):
        raise ValueError('Lenh khong duoc phep')
    service = local_services().get(key)
    if not service or service.get('restart_allowed' if action == 'restart' else 'logs_allowed') is not True:
        raise ValueError('Dich vu chua duoc cap quyen tai VPS')
    if action == 'restart':
        args = ['docker', 'restart', '--time', '20', service['name']] if service['type'] == 'docker' else ['systemctl', 'restart', '--', service['name']]
        result = execute(args, 40)
        if result.returncode:
            raise ValueError('Restart that bai; kiem tra truc tiep tai VPS')
        return 'Da thuc hien restart. Trang thai: ' + service_state(service) + '. Can kiem tra ung dung de xac nhan hoat dong.'
    args = ['docker', 'logs', '--tail', '60', '--since', '15m', service['name']] if service['type'] == 'docker' else ['journalctl', '--unit', service['name'], '--lines', '60', '--since', '15 minutes ago', '--no-pager']
    result = execute(args)
    if result.returncode:
        raise ValueError('Khong doc duoc log dich vu')
    return redact(result.stdout + result.stderr)


def cpu_read():
    values = [int(n) for n in Path('/proc/stat').read_text().splitlines()[0].split()[1:9]]
    return sum(values), values[3] + (values[4] if len(values) > 4 else 0)


def metrics(previous):
    current = cpu_read()
    cpu = None
    if previous and current[0] > previous[0]:
        cpu = round(max(0, min(100, (1 - (current[1]-previous[1])/(current[0]-previous[0]))*100)), 1)
    memory = {line.split(':', 1)[0]: int(line.split(':', 1)[1].split()[0]) for line in Path('/proc/meminfo').read_text().splitlines()}
    disk = shutil.disk_usage('/')
    return dict(cpu=cpu, ram=round((1-memory.get('MemAvailable', memory['MemFree'])/memory['MemTotal'])*100, 1),
                disk=round(disk.used/disk.total*100, 1), disk_free_gib=round(disk.free/1024**3, 2),
                uptime=int(float(Path('/proc/uptime').read_text().split()[0])), cores=os.cpu_count(),
                memory_gib=round(memory['MemTotal']/1024**2, 2), hostname=platform.node(), arch=platform.machine()), current


def journal(path):
    db = sqlite3.connect(path)
    db.execute('CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, started INTEGER, ok INTEGER, message TEXT, ack INTEGER NOT NULL DEFAULT 0)')
    db.commit()
    return db


def run_job(db, job):
    identifier = job.get('id')
    if not isinstance(identifier, str) or not re.fullmatch(r'[a-f0-9-]{36}', identifier):
        return
    # Persist before command execution. A crash or repeated delivery must never restart twice.
    try:
        db.execute('INSERT INTO jobs(id,started,message) VALUES(?,?,?)',
                   (identifier, int(time.time()), 'Chua ro ket qua sau khi agent bi gian doan; khong tu thuc thi lai.'))
        db.commit()
    except sqlite3.IntegrityError:
        return
    try:
        message, ok = perform(job), 1
    except subprocess.TimeoutExpired:
        message, ok = 'Lenh het thoi gian cho; ket qua chua ro. Kiem tra truc tiep, khong tu chay lai.', 0
    except Exception as exc:
        message, ok = str(exc) if isinstance(exc, ValueError) else 'Agent gap loi; kiem tra truc tiep tai VPS.', 0
    db.execute('UPDATE jobs SET ok=?,message=? WHERE id=?', (ok, message, identifier))
    db.commit()


def request(cfg, payload):
    req = urllib.request.Request(cfg['origin'] + '/agent/' + cfg['node_id'] + '/cycle',
        json.dumps(payload).encode(), {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg['token'], 'User-Agent': USER_AGENT})
    with urllib.request.urlopen(req, timeout=25) as result:
        data = result.read(128000)
    return json.loads(data)


def main():
    cfg = json.loads(CONFIG.read_text())
    if cfg.get('origin') != 'https://vps.huyhanhmarketing.io.vn' or not SLUG.fullmatch(cfg.get('node_id', '')) or not re.fullmatch(r'[a-f0-9]{64}', cfg.get('token', '')):
        raise ValueError('Cau hinh agent khong hop le')
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    db, previous = journal(STATE/'jobs.sqlite'), None
    while True:
        try:
            measure, current = metrics(previous)
            previous = current
            results = [dict(id=row[0], ok=row[1] == 1, message=row[2]) for row in db.execute('SELECT id,ok,message FROM jobs WHERE ack=0 ORDER BY started LIMIT 5')]
            response = request(cfg, dict(version=VERSION, metrics=measure, services=service_list(), results=results))
            for identifier in response.get('ack', []):
                db.execute('UPDATE jobs SET ack=1 WHERE id=?', (identifier,))
            db.execute('DELETE FROM jobs WHERE ack=1 AND started<?', (int(time.time())-30*86400,))
            db.commit()
            if response.get('job'):
                run_job(db, response['job'])
            print('Dong bo trang thai thanh cong.', flush=True)
        except Exception:
            # Never print request URLs, auth headers, tokens, payloads or application logs.
            print('Dong bo chua thanh cong; kiem tra DNS/HTTPS/token va cau hinh agent.', flush=True)
        time.sleep(30)


if __name__ == '__main__':
    main()
