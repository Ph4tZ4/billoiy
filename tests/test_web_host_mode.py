import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app.server import create_app


class WebHostModeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / 'cane.sqlite3'
        self.host = 'https://billoiy.bobok.site'
        self.proxy_env = {
            'REMOTE_ADDR': '127.0.0.1',
            'HTTP_X_FORWARDED_FOR': '203.0.113.10',
            'HTTP_X_FORWARDED_PROTO': 'https',
            'HTTP_X_FORWARDED_HOST': 'billoiy.bobok.site',
        }

    def tearDown(self):
        self.tmp.cleanup()

    def make_client(self, env):
        with patch.dict(os.environ, env, clear=False):
            app = create_app(self.db_path, web_host_mode=True)
            return app, app.test_client()

    def test_fail_closed_when_admin_password_missing(self):
        env = {'BILLOIY_ADMIN_PASSWORD': '', 'BILLOIY_ADMIN_PASSWORD_HASH': ''}
        with patch.dict(os.environ, env, clear=False):
            app = create_app(self.db_path, web_host_mode=True)
            client = app.test_client()
            health = client.get('/api/health', base_url=self.host, environ_overrides=self.proxy_env)
            self.assertEqual(health.status_code, 200)
            self.assertFalse(health.json['configured'])
            self.assertEqual(health.json['mode'], 'web')

            res = client.get('/api/dashboard', base_url=self.host, environ_overrides=self.proxy_env)
            self.assertEqual(res.status_code, 503)

            login = client.post(
                '/api/login',
                json={'password': 'anything-123'},
                headers={'Origin': self.host},
                base_url=self.host,
                environ_overrides=self.proxy_env,
            )
            self.assertEqual(login.status_code, 400)

    def test_admin_full_access_csrf_password_rotation_and_logout(self):
        env = {'BILLOIY_ADMIN_PASSWORD': 'AdminPass-2570!', 'BILLOIY_ADMIN_PASSWORD_HASH': ''}
        with patch.dict(os.environ, env, clear=False):
            app = create_app(self.db_path, web_host_mode=True)
            client = app.test_client()

            self.assertEqual(
                client.get('/', base_url=self.host, environ_overrides=self.proxy_env).status_code,
                302,
            )
            self.assertEqual(
                client.get('/api/dashboard', base_url=self.host, environ_overrides=self.proxy_env).status_code,
                401,
            )

            bad = client.post(
                '/api/login',
                json={'password': 'wrong-password'},
                headers={'Origin': self.host},
                base_url=self.host,
                environ_overrides=self.proxy_env,
            )
            self.assertEqual(bad.status_code, 400)

            ok = client.post(
                '/api/login',
                json={'password': 'AdminPass-2570!'},
                headers={'Origin': self.host},
                base_url=self.host,
                environ_overrides=self.proxy_env,
            )
            self.assertEqual(ok.status_code, 200)
            self.assertEqual(ok.json['role'], 'admin')

            access = client.get('/api/token', base_url=self.host, environ_overrides=self.proxy_env).json
            self.assertFalse(access['view_only'])
            self.assertTrue(access['web_mode'])
            self.assertTrue(access['token'])

            # POST without token is rejected
            no_tok = client.post(
                '/api/backup',
                json={},
                base_url=self.host,
                environ_overrides=self.proxy_env,
            )
            self.assertEqual(no_tok.status_code, 403)

            # POST with session CSRF token succeeds
            with_tok = client.post(
                '/api/backup',
                json={},
                headers={'X-App-Token': access['token']},
                base_url=self.host,
                environ_overrides=self.proxy_env,
            )
            self.assertEqual(with_tok.status_code, 200)

            # Changing env password invalidates existing session immediately
            with patch.dict(os.environ, {'BILLOIY_ADMIN_PASSWORD': 'RotatedPass-2570!'}, clear=False):
                revoked = client.get('/api/dashboard', base_url=self.host, environ_overrides=self.proxy_env)
                self.assertEqual(revoked.status_code, 401)

            # Logout clears session
            out = client.post(
                '/api/logout',
                headers={'Origin': self.host},
                base_url=self.host,
                environ_overrides=self.proxy_env,
            )
            self.assertEqual(out.status_code, 200)
            self.assertEqual(
                client.get('/api/dashboard', base_url=self.host, environ_overrides=self.proxy_env).status_code,
                401,
            )

    def test_viewer_password_stays_read_only_in_web_mode(self):
        env = {'BILLOIY_ADMIN_PASSWORD': 'AdminPass-2570!', 'BILLOIY_ADMIN_PASSWORD_HASH': ''}
        with patch.dict(os.environ, env, clear=False):
            app = create_app(self.db_path, web_host_mode=True)
            app.config['SHARING'].configure(True, 'ViewerPass-2570!')
            client = app.test_client()

            ok = client.post(
                '/api/login',
                json={'password': 'ViewerPass-2570!'},
                headers={'Origin': self.host},
                base_url=self.host,
                environ_overrides=self.proxy_env,
            )
            self.assertEqual(ok.status_code, 200)
            self.assertEqual(ok.json['role'], 'viewer')

            access = client.get('/api/token', base_url=self.host, environ_overrides=self.proxy_env).json
            self.assertTrue(access['view_only'])
            self.assertIsNone(access['token'])

            self.assertEqual(
                client.get('/api/dashboard', base_url=self.host, environ_overrides=self.proxy_env).status_code,
                200,
            )
            self.assertEqual(
                client.post('/api/backup', json={}, base_url=self.host, environ_overrides=self.proxy_env).status_code,
                403,
            )


if __name__ == '__main__':
    unittest.main()
