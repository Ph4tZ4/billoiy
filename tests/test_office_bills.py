import tempfile
import unittest
from pathlib import Path

from app.server import create_app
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


if __name__ == '__main__':
    unittest.main()
