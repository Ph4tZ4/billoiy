import json
import tempfile
import unittest
from pathlib import Path

from app.server import create_app
from app.sheet_sync import sync_entries
from tests.test_office_workflow import record, workbook


class OfficeBillsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.app = create_app(Path(temp.name)/'test.sqlite3')
        self.store = self.app.config['STORE']
        office = self.app.config['OFFICE']
        path = Path(temp.name)/'office.xlsx'
        path.write_bytes(workbook([
            record('TEST041/1', day='2026-12-06'), record('TEST041/2', day='2026-12-07'),
            record('TEST042/3', day='2026-12-08', station='สถานี 042'),
        ]))
        office.commit(office.preview(path, 'office.xlsx', '2026-12-08T18:00')['token'])
        self.store.scan('TEST041/1')
        self.store.scan('TEST041/2')
        with self.store.connect() as db:
            db.execute("UPDATE entries SET paid=1 WHERE bill='TEST041/2'")

    def test_states_filters_and_api(self):
        result = self.store.office_bills()
        totals = result['totals']
        self.assertEqual((totals['count'], totals['waiting'], totals['received'], totals['paid']), (3, 1, 1, 1))
        self.assertEqual(totals['weight'], 30)
        self.assertEqual([r['bill'] for r in result['rows']], ['TEST042/3', 'TEST041/2', 'TEST041/1'])
        self.assertEqual({s['station']: s['count'] for s in result['stations']}, {'สถานี 041': 2, 'สถานี 042': 1})

        self.assertEqual([r['bill'] for r in self.store.office_bills(state='waiting')['rows']], ['TEST042/3'])
        self.assertEqual(self.store.office_bills(station='สถานี 041')['totals']['count'], 2)
        self.assertEqual(self.store.office_bills(station='สถานี 041\nสถานี 042')['totals']['count'], 3)
        with self.store.connect() as db:  # leading station codes work like full names, without matching other codes
            db.execute("UPDATE bills SET station='600041 สถานี ก' WHERE station='สถานี 041'")
        self.assertEqual(self.store.office_bills(station='600041\nสถานี 042')['totals']['count'], 3)
        self.assertEqual(self.store.office_bills(station='60004')['totals']['count'], 0)
        self.assertEqual(self.store.missing_bills(station='600041')['groups']['dropped']['count'], 0)
        with self.store.connect() as db:
            db.execute("UPDATE bills SET station='สถานี 041' WHERE station='600041 สถานี ก'")
        self.assertEqual(len(self.app.config['OPS'].filtered({'station': 'สถานี 041\nสถานี 042'})), 2)
        self.assertEqual(self.store.office_bills(start='2026-12-07', end='2026-12-07')['totals']['count'], 1)
        self.assertEqual(self.store.office_bills(search='041/2')['totals']['paid'], 1)
        self.assertEqual(self.store.office_bills(page=2)['rows'], [])
        with self.assertRaises(ValueError):
            self.store.office_bills(state='bogus')
        with self.assertRaises(ValueError):
            self.store.office_bills(issue='bogus')
        self.assertEqual([d['date'] for d in result['daily']], ['2026-12-06', '2026-12-07', '2026-12-08'])
        self.assertEqual(result['grades'], [dict(grade='1', count=3, weight=30)])
        self.assertEqual(result['available_grades'], ['1'])
        self.assertEqual(self.store.office_bills(grade='1')['totals']['count'], 3)
        self.assertEqual(self.store.office_bills(grade='2')['totals']['count'], 0)
        self.assertEqual(totals['oil_bills'], 3)
        self.assertEqual(self.store.office_bills(issue='oil_bills')['totals']['count'], 3)
        self.assertEqual(self.store.office_bills(issue='no_ccs')['totals']['count'], 0)
        self.assertEqual(totals['overdue'], 1)  # TEST042/3 dated 2026-12-08, never brought in

        headers = {'X-App-Token': self.app.config['TOKEN']}
        response = self.app.test_client().get('/api/office-bills?state=received', headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual([r['bill'] for r in response.json['rows']], ['TEST041/1'])

    def test_manual_state(self):
        client, headers = self.app.test_client(), {'X-App-Token': self.app.config['TOKEN']}
        def put(bill, state, reason='หักหนี้'):
            return client.post('/api/bill-state', json=dict(bill=bill, state=state, reason=reason), headers=headers).status_code
        def states():
            return {r['bill']: (r['state'], r['reason']) for r in self.store.office_bills()['rows']}

        self.assertEqual(put('TEST042/3', 'debt'), 200)
        totals = self.store.office_bills()['totals']
        self.assertEqual((totals['waiting'], totals['received'], totals['debt'], totals['paid']), (0, 1, 1, 1))
        self.assertEqual((totals['overdue'], totals['debt_weight']), (0, 10))
        self.assertEqual([r['bill'] for r in self.store.office_bills(state='debt')['rows']], ['TEST042/3'])
        self.assertEqual(self.store.missing_bills()['system']['count'], 2)  # debt is kept apart from claimed
        for state in ('debt', 'lost'):
            self.assertEqual(put('TEST042/3', state), 200)
            totals = self.store.office_bills()['totals']
            self.assertEqual((totals['received'] + totals['paid'], totals['waiting'], totals[state]), (2, 0, 1))
            self.assertEqual(sum(g['count'] for g in self.store.missing_bills()['groups'].values()), 0)

        self.assertEqual(put('TEST041/1', 'waiting', 'ยิงผิด'), 200)  # overrides a scan
        sync_entries(self.store, {}, 0)
        self.assertEqual(states()['TEST041/1'], ('waiting', 'ยิงผิด'))
        self.assertEqual(put('TEST041/1', 'received'), 200)  # back to what the scan says: no override left
        self.assertEqual(put('TEST042/3', 'waiting'), 200)
        self.store.scan('TEST042/3')
        self.assertEqual(states(), {'TEST041/1': ('received', None), 'TEST041/2': ('paid', None), 'TEST042/3': ('received', None)})

        for bad in [('TEST041/2', 'waiting'), ('TEST041/1', 'paid'), ('TEST041/1', 'debt', ' '), ('NOPE/1', 'debt')]:
            self.assertEqual(put(*bad), 400, bad)
        self.assertEqual(client.post('/api/bill-state', json=dict(bill='TEST041/1', state='debt', reason='x')).status_code, 403)
        log = client.get('/api/bill-state?bill=TEST041/1').json['history']
        self.assertEqual([json.loads(h['after_data']) for h in log],
                         [dict(bill='TEST041/1', state='received', reason='หักหนี้'), dict(bill='TEST041/1', state='waiting', reason='ยิงผิด')])

    def test_missing_bills(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        app = create_app(Path(temp.name)/'test.sqlite3')
        store, office = app.config['STORE'], app.config['OFFICE']

        def bill(name, weight, quota=101, station='สถานี 041'):
            row = record(name, station=station)
            row[0], row[9] = quota, weight
            return row
        path = Path(temp.name)/'office.xlsx'
        path.write_bytes(workbook([
            bill('TEST041/1', 10.26), bill('TEST041/2', 3.5), bill('TEST041/3', 4, quota=999),
            bill('TEST041/10', 5.125), bill('TEST041/11', 7),
            bill('TEST042/1', 8, station='สถานี 042'),
            bill('TEST000/1', 20, station='โรงงาน'), bill('TEST000/2', 30, station='โรงงาน'),
        ]))
        office.commit(office.preview(path, 'office.xlsx', '2026-12-08T18:00')['token'])
        for name in ('TEST041/1', 'TEST041/10', 'TEST000/2'):
            store.scan(name)

        stations = 'สถานี 041\nสถานี 042'

        def names(result):
            return {k: [r['bill'] for r in v['rows']] for k, v in result['groups'].items()}
        result = store.missing_bills(station=stations)
        self.assertEqual(names(result), dict(dropped=['TEST041/2'], other=['TEST041/3'], pending=['TEST041/11'], unused=[]))
        self.assertEqual(result['groups']['unused']['count'], 1)
        self.assertEqual(result['system'], dict(count=2, weight=15.385))
        self.assertIsNone(result['diff'])

        # 3.5 dropped + bill 1 added twice by hand, with a 0.003 rounding slip
        result = store.missing_bills(station=stations, hand='29.148')
        self.assertEqual((result['diff'], result['remaining']), (13.763, 10.263))
        self.assertEqual([(r['bill'], r['received']) for r in result['matches']], [('TEST041/1', True)])
        self.assertEqual([r['bill'] for r in store.missing_bills(station=stations, hand='18.885')['matches']], ['TEST041/2'])
        self.assertEqual(store.missing_bills(station=stations, hand='15.385')['matches'], [])
        # Hand total below the program: only scanned bills can explain it
        self.assertEqual([r['bill'] for r in store.missing_bills(station=stations, hand='10.26')['matches']], ['TEST041/10'])
        self.assertEqual(names(store.missing_bills(station='รวมโรงงาน'))['dropped'], ['TEST000/1'])
        self.assertEqual(store.missing_bills()['system']['count'], 3)  # no station picked: everything, factory included
        for bad in ('abc', '-1', 'NaN'):
            with self.assertRaises(ValueError):
                store.missing_bills(hand=bad)

        client = app.test_client()
        self.assertEqual(client.get('/api/missing-bills?hand=1,000').json['hand'], 1000)
        self.assertEqual(client.get('/api/missing-bills?hand=abc').status_code, 400)


if __name__ == '__main__':
    unittest.main()
