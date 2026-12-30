"""Authenticated access for local network sharing and full web hosting mode."""
import hashlib
import hmac
import os
import secrets
import socket
import time
from ipaddress import ip_address
from flask import request, jsonify, session, redirect, g
from werkzeug.security import generate_password_hash, check_password_hash

READ_APIS={'/api/token','/api/state','/api/dashboard','/api/office-bills','/api/missing-bills','/api/bill','/api/dashboard/issues','/api/detail','/api/report','/api/export'}
ASSETS={'/style.css','/app.js','/dashboard.js','/trend.js','/operations.js','/responsive.js','/logo.png','/logo-web.png','/login.css','/favicon.ico'}
class Sharing:
    def __init__(self,app,store):
        self.app=app;self.store=store;self.attempts={}
        with store.connect() as db:
            db.execute('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)',('session_secret',secrets.token_hex(32)))
            app.secret_key=db.execute("SELECT value FROM metadata WHERE key='session_secret'").fetchone()[0]
        lifetime=8*3600 if app.config.get('WEB_HOST_MODE') else 3600
        app.config.update(SESSION_COOKIE_HTTPONLY=True,SESSION_COOKIE_SAMESITE='Strict',PERMANENT_SESSION_LIFETIME=lifetime)
    def admin_credential(self):
        pw_hash=(os.environ.get('BILLOIY_ADMIN_PASSWORD_HASH') or '').strip()
        if pw_hash:return ('hash',pw_hash)
        pw=os.environ.get('BILLOIY_ADMIN_PASSWORD') or ''
        if len(pw)>=8:return ('plain',pw)
        return (None,'')
    def admin_configured(self):
        return self.admin_credential()[0] is not None
    def admin_fingerprint(self):
        kind,secret=self.admin_credential()
        if not kind:return ''
        return hashlib.sha256(f'{kind}:{secret}'.encode('utf-8')).hexdigest()[:32]
    def check_admin_password(self,password):
        kind,secret=self.admin_credential()
        if kind=='hash':return check_password_hash(secret,password)
        if kind=='plain':return hmac.compare_digest(secret,password)
        return False
    def settings(self):
        with self.store.connect() as db:return dict(db.execute("SELECT key,value FROM metadata WHERE key LIKE 'share_%'").fetchall())
    def configure(self,enabled,password=None):
        current=self.settings()
        if enabled and not password and not current.get('share_password'):raise ValueError('กรุณาตั้งรหัสเข้าใช้งานอย่างน้อย 8 ตัวอักษร')
        if password and len(password)<8:raise ValueError('รหัสเข้าใช้งานต้องมีอย่างน้อย 8 ตัวอักษร')
        with self.store.connect() as db:
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)',('share_enabled','1' if enabled else '0'))
            if password:
                db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)',('share_password',generate_password_hash(password,method='pbkdf2:sha256:1000000')))
            # Changing sharing options invalidates sessions on other devices.
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)',('share_revision',secrets.token_hex(16)))
    def local(self):
        try:return ip_address(request.remote_addr or '').is_loopback
        except ValueError:return False
    def guard(self):
        if self.app.config.get('WEB_HOST_MODE'):
            if request.path in ASSETS or request.path in ('/login','/api/login','/api/logout','/api/health'):
                g.view_only=True
                return None
            if not self.admin_configured():
                g.view_only=True
                if request.path=='/':return redirect('/login')
                return jsonify(error='ยังไม่ได้ตั้งค่า BILLOIY_ADMIN_PASSWORD อย่างน้อย 8 ตัวอักษรใน Environment variables ของโฮสต์'),503
            fp=self.admin_fingerprint()
            if session.get('web_role')=='admin' and fp and hmac.compare_digest(str(session.get('web_fingerprint') or ''),fp):
                if not session.get('csrf_token'):session['csrf_token']=secrets.token_urlsafe(24)
                g.view_only=False
                return None
            config=self.settings()
            if session.get('web_role')=='viewer' and config.get('share_enabled')=='1' and session.get('view_revision')==config.get('share_revision'):
                g.view_only=True
                if request.method=='GET' and (request.path=='/' or request.path in READ_APIS):return None
                return jsonify(error='อุปกรณ์นี้เปิดดูข้อมูลได้เท่านั้น'),403
            g.view_only=True
            if request.path=='/':return redirect('/login')
            return jsonify(error='กรุณาเข้าสู่ระบบเพื่อใช้งาน'),401
        g.view_only=self.app.config.get('VIEWER_ONLY',False) or not self.local()
        if not g.view_only:
            if request.host.split(':')[0] not in ('127.0.0.1','localhost','[::1]'):
                return jsonify(error='เปิดโปรแกรมบนเครื่องนี้ด้วย localhost'),403
            return None
        config=self.settings()
        if config.get('share_enabled')!='1':return jsonify(error='ยังไม่ได้เปิดให้ดูข้อมูลจากอุปกรณ์อื่น'),403
        try:
            addr=ip_address(request.remote_addr)
            if not self.app.config.get('VIEWER_ONLY') and not addr.is_private:return jsonify(error='โหมดนี้รองรับเครือข่ายส่วนตัวเท่านั้น'),403
        except ValueError:return jsonify(error='การเชื่อมต่อไม่ถูกต้อง'),403
        if request.path in ASSETS:return None
        if request.path in ('/login','/api/login'):return None
        if session.get('view_revision')!=config.get('share_revision'):
            if request.path=='/':return redirect('/login')
            return jsonify(error='กรุณาเข้าสู่ระบบเพื่อดูข้อมูล'),401
        if request.method=='GET' and (request.path=='/' or request.path in READ_APIS):return None
        return jsonify(error='อุปกรณ์นี้เปิดดูข้อมูลได้เท่านั้น'),403
    def login(self,password):
        use_cf=self.app.config.get('VIEWER_ONLY') or self.app.config.get('WEB_HOST_MODE')
        peer=request.headers.get('CF-Connecting-IP',request.remote_addr) if use_cf else request.remote_addr
        now=time.monotonic();attempts=[t for t in self.attempts.get(peer,[]) if now-t<300]
        if len(attempts)>=10:raise ValueError('ลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอ 5 นาที')
        config=self.settings()
        if self.app.config.get('WEB_HOST_MODE'):
            if not self.admin_configured():
                raise ValueError('ระบบยังไม่ได้ตั้งค่า BILLOIY_ADMIN_PASSWORD อย่างน้อย 8 ตัวอักษรบนโฮสต์')
            if self.check_admin_password(password):
                self.attempts.pop(peer,None);session.clear()
                session['web_role']='admin'
                session['web_fingerprint']=self.admin_fingerprint()
                session['csrf_token']=secrets.token_urlsafe(24)
                session.permanent=True
                return 'admin'
            if config.get('share_enabled')=='1' and config.get('share_password') and check_password_hash(config['share_password'],password):
                self.attempts.pop(peer,None);session.clear()
                session['web_role']='viewer'
                session['view_revision']=config.get('share_revision')
                session.permanent=True
                return 'viewer'
            attempts.append(now);self.attempts[peer]=attempts
            raise ValueError('รหัสเข้าใช้งานไม่ถูกต้อง')
        correct=bool(config.get('share_password')) and check_password_hash(config['share_password'],password)
        if not correct:
            attempts.append(now);self.attempts[peer]=attempts;raise ValueError('รหัสเข้าใช้งานไม่ถูกต้อง')
        self.attempts.pop(peer,None);session.clear();session['view_revision']=config.get('share_revision');session.permanent=True
        return 'viewer'
    def info(self):
        config=self.settings();addresses=set()
        try:
            with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as connection:
                connection.connect(('192.0.2.1',9));addresses.add(connection.getsockname()[0])
        except OSError:pass
        try:addresses.update(a[4][0] for a in socket.getaddrinfo(socket.gethostname(),None,socket.AF_INET))
        except OSError:pass
        port=request.host.rsplit(':',1)[1] if ':' in request.host else '80'
        return dict(enabled=config.get('share_enabled')=='1',configured=bool(config.get('share_password')),urls=[f'http://{a}:{port}' for a in sorted(addresses) if not ip_address(a).is_loopback])
