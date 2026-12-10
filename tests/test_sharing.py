import tempfile
import unittest
from pathlib import Path
from app.server import create_app

class SharingTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.app=create_app(Path(self.tmp.name)/'db.sqlite3');self.client=self.app.test_client();self.network={'REMOTE_ADDR':'192.168.1.50'};self.host='http://192.168.1.20:8766';self.token=self.app.config['TOKEN']
    def tearDown(self):self.tmp.cleanup()
    def remote(self,path,method='GET',data=None):
        return self.client.open(path,method=method,json=data,base_url=self.host,environ_overrides=self.network)
    def enable(self):self.app.config['SHARING'].configure(True,'test-password-123')
    def login(self):return self.remote('/api/login','POST',{'password':'test-password-123'})
    def test_disabled_auth_and_read_only(self):
        self.assertEqual(self.remote('/api/dashboard').status_code,403);self.enable()
        self.assertEqual(self.remote('/').status_code,302)
        self.assertEqual(self.remote('/api/dashboard').status_code,401)
        self.assertEqual(self.remote('/api/login','POST',{'password':'wrong'}).status_code,400)
        self.assertEqual(self.login().status_code,200)
        access=self.remote('/api/token').json;self.assertTrue(access['view_only']);self.assertIsNone(access['token'])
        self.assertEqual(self.remote('/api/dashboard').status_code,200)
        asset=self.remote('/trend.js')
        self.assertEqual(asset.status_code,200)
        asset.close()
        self.assertEqual(self.remote('/api/report').status_code,200)
        self.assertEqual(self.remote('/api/operations').status_code,403)
        self.assertEqual(self.remote('/api/backup/download?name=x').status_code,403)
        self.assertEqual(self.remote('/api/delete','POST',{'id':1}).status_code,403)
        self.assertEqual(self.remote('/api/sharing','POST',{'enabled':False}).status_code,403)
    def test_sessions_revoked_and_local_write_unchanged(self):
        self.enable();self.login();self.app.config['SHARING'].configure(True,'new-password-123')
        self.assertEqual(self.remote('/api/dashboard').status_code,401)
        self.assertEqual(self.client.get('/api/token').json['token'],self.token)
        self.assertEqual(self.client.post('/api/backup',json={},headers={'X-App-Token':self.token}).status_code,200)
        self.app.config['SHARING'].configure(False)
        self.assertEqual(self.remote('/api/dashboard').status_code,403)
    def test_origin_public_address_and_throttle(self):
        self.enable()
        r=self.client.post('/api/login',json={'password':'test-password-123'},headers={'Origin':'http://other.example'},base_url=self.host,environ_overrides=self.network)
        self.assertEqual(r.status_code,403)
        self.assertEqual(self.client.get('/api/dashboard',environ_overrides={'REMOTE_ADDR':'8.8.8.8'}).status_code,403)
        for _ in range(10):self.remote('/api/login','POST',{'password':'wrong'})
        self.assertIn('5 นาที',self.login().json['error'])
    def test_weak_password_rejected(self):
        with self.assertRaises(ValueError):self.app.config['SHARING'].configure(True,'short')

if __name__=='__main__':unittest.main()
