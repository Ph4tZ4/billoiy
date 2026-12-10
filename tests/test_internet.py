import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from app.server import create_app
from app.internet import Internet

class InternetViewerTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name)/'db.sqlite3';self.admin=create_app(self.path);self.admin.config['SHARING'].configure(True,'viewer-password-2026');self.viewer=create_app(self.path,viewer_only=True,request_lock=self.admin.config['REQUEST_LOCK']);self.client=self.viewer.test_client();self.host='https://demo.trycloudflare.com'
    def tearDown(self):self.tmp.cleanup()
    def test_loopback_tunnel_is_always_authenticated_read_only(self):
        self.assertEqual(self.client.get('/api/token',base_url=self.host).status_code,401)
        login=self.client.post('/api/login',base_url=self.host,json={'password':'viewer-password-2026'},headers={'Origin':self.host});self.assertEqual(login.status_code,200)
        cookie=login.headers['Set-Cookie'];self.assertIn('Secure',cookie);self.assertIn('HttpOnly',cookie);self.assertIn('SameSite=Strict',cookie)
        access=self.client.get('/api/token',base_url=self.host).json;self.assertTrue(access['view_only']);self.assertIsNone(access['token'])
        for path in ('/api/delete','/api/sharing','/api/internet/start','/api/backup','/api/payment'):
            result=self.client.post(path,base_url=self.host,json={'id':1},headers={'X-App-Token':self.admin.config['TOKEN']});self.assertEqual(result.status_code,403)
        self.assertEqual(self.client.get('/api/dashboard',base_url=self.host).status_code,200)
    def test_proxy_https_origin_is_supported(self):
        response=self.client.post('/api/login',base_url='http://demo.trycloudflare.com',headers={'X-Forwarded-Proto':'https','Origin':self.host},json={'password':'viewer-password-2026'})
        self.assertEqual(response.status_code,200)
    def test_bundled_binary_and_start_idempotence(self):
        manager=Internet('http://127.0.0.1:1',self.tmp.name)
        with patch('app.internet.shutil.which',return_value='/mock/cloudflared'):self.assertEqual(manager.executable(),'/mock/cloudflared')
        manager.state='running';manager.url=self.host
        with patch('app.internet.threading.Thread') as thread:
            self.assertEqual(manager.start()['url'],self.host);thread.assert_not_called()
        self.assertEqual(manager.stop()['state'],'stopped')

if __name__=='__main__':unittest.main()
