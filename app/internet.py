"""Start and stop an authenticated viewer through a temporary Cloudflare tunnel."""
import hashlib
import io
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

class Internet:
    def __init__(self,origin,data_dir):
        self.origin=origin;self.data_dir=Path(data_dir);self.process=None;self.url=None;self.state='stopped';self.error='';self.lock=threading.Lock();self.stop_event=threading.Event();self.worker=None
    def status(self):
        return dict(state=self.state,url=self.url if self.state=='running' else None,error=self.error)
    def executable(self):
        name='cloudflared.exe' if os.name=='nt' else 'cloudflared'
        bundled=Path(getattr(sys,'_MEIPASS',Path(__file__).resolve().parent.parent))/name
        cached=self.data_dir/'tools'/name
        if bundled.is_file():return str(bundled)
        installed=shutil.which('cloudflared')
        if installed:return installed
        if cached.is_file():return str(cached)
        machine=platform.machine().lower();system=platform.system()
        if system=='Windows':asset_name='cloudflared-windows-arm64.exe' if machine in ('arm64','aarch64') else 'cloudflared-windows-amd64.exe'
        elif system=='Darwin':asset_name='cloudflared-darwin-arm64.tgz' if machine in ('arm64','aarch64') else 'cloudflared-darwin-amd64.tgz'
        elif system=='Linux':asset_name='cloudflared-linux-arm64' if machine in ('arm64','aarch64') else 'cloudflared-linux-amd64'
        else:raise ValueError('ระบบนี้ไม่รองรับ cloudflared')
        request=urllib.request.Request('https://api.github.com/repos/cloudflare/cloudflared/releases/latest',headers={'User-Agent':'Cane2570','Accept':'application/vnd.github+json'})
        with urllib.request.urlopen(request,timeout=30) as response:release=json.load(response)
        asset=next((a for a in release['assets'] if a['name']==asset_name),None)
        if not asset or not (asset.get('digest') or '').startswith('sha256:'):raise ValueError('ไม่พบไฟล์ cloudflared ที่ตรวจสอบได้ กรุณาติดตั้ง cloudflared จาก Cloudflare')
        with urllib.request.urlopen(asset['browser_download_url'],timeout=60) as response:payload=response.read()
        if hashlib.sha256(payload).hexdigest()!=asset['digest'].split(':',1)[1]:raise ValueError('ตรวจสอบไฟล์ cloudflared ไม่ผ่าน')
        if asset_name.endswith('.tgz'):
            with tarfile.open(fileobj=io.BytesIO(payload),mode='r:gz') as archive:
                member=next((m for m in archive.getmembers() if Path(m.name).name=='cloudflared' and m.isfile()),None)
                if not member:raise ValueError('ไฟล์ cloudflared ไม่ถูกต้อง')
                payload=archive.extractfile(member).read()
        cached.parent.mkdir(parents=True,exist_ok=True);temp=cached.with_suffix('.download');temp.write_bytes(payload);temp.chmod(0o700);temp.replace(cached)
        return str(cached)
    def start(self):
        with self.lock:
            if self.state in ('starting','running') or (self.worker and self.worker.is_alive()):return self.status()
            self.state='starting';self.url=None;self.error='';self.stop_event.clear()
            self.worker=threading.Thread(target=self._run,daemon=True);self.worker.start()
        return self.status()
    def _run(self):
        try:
            executable=self.executable()
            if self.stop_event.is_set():return
            with tempfile.TemporaryDirectory(prefix='cane-tunnel-') as folder:
                config=Path(folder)/'config.yml';config.write_text('{}\n')
                environment={k:v for k,v in os.environ.items() if not k.startswith('TUNNEL_')}
                command=[executable,'tunnel','--no-autoupdate','--config',str(config),'--url',self.origin,'--protocol','http2']
                options=dict(stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True,encoding='utf-8',errors='replace',env=environment,cwd=folder)
                if os.name=='nt':options['creationflags']=subprocess.CREATE_NO_WINDOW
                self.process=subprocess.Popen(command,**options)
                if self.stop_event.is_set():self.process.terminate()
                # Stop a startup that never establishes a connection.
                timer=threading.Timer(75,self._timeout);timer.daemon=True;timer.start()
                try:
                    for line in self.process.stdout:
                        found=re.search(r'https://[a-z0-9-]+\.trycloudflare\.com',line)
                        if found:self.url=found.group(0)
                        if self.url and ('Registered tunnel connection' in line or 'registered tunnel connection' in line):self.state='running';timer.cancel()
                        if self.stop_event.is_set():break
                    self.process.wait(timeout=10)
                    if not self.stop_event.is_set() and self.state!='error':self.state='error';self.error='การเชื่อมต่อหยุดทำงาน กรุณากดเริ่มใหม่'
                finally:timer.cancel()
        except Exception as error:
            if not self.stop_event.is_set():self.state='error';self.error='เปิดการเชื่อมต่อไม่สำเร็จ: '+str(error)
        finally:
            if self.process and self.process.poll() is None:
                self.process.terminate()
                try:self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:self.process.kill();self.process.wait(timeout=5)
            self.process=None
            if self.stop_event.is_set():self.state='stopped';self.url=None
    def _timeout(self):
        if self.state=='starting':
            self.state='error';self.error='เชื่อมต่อไม่สำเร็จภายในเวลาที่กำหนด กรุณาตรวจอินเทอร์เน็ตแล้วลองใหม่'
            if self.process and self.process.poll() is None:self.process.terminate()
    def stop(self):
        self.stop_event.set()
        if self.process and self.process.poll() is None:
            self.process.terminate()
            try:self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:self.process.kill();self.process.wait(timeout=5)
        if self.worker:self.worker.join(timeout=6)
        self.state='stopped';self.url=None
        return self.status()
