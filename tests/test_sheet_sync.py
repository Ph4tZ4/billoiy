import tempfile
import unittest
from pathlib import Path

from app.server import create_app
from app.sheet_sync import sync_once

HEADER = ['Quota No.', 'ชื่อ - สกุล', 'เลขที่บิลรับอ้อย', 'โรงงานที่รับซื้อ', 'จุดรับซื้อ', 'วันที่', 'เกรดอ้อย',
          'น้ำหนักรวม', 'น้ำหนักรถบรรทุก', 'น้ำหนักอ้อยสุทธิ', 'CCS', 'ทะเบียนรถบรรทุก', 'ราคาน้ำมันรวม', 'จำนวนน้ำมัน(ลิตร)']
SCAN_HEADER = ['Quota No.', 'เลขที่บิลรับอ้อย'] + [''] * 17 + ['ช่องยิงบาร์โค้ด', 'สถานะ']
STATION = '600041 สถานีทดสอบ'


def bill_row(bill):
    # API omits trailing empty cells, so oil/liters are missing like in the real sheet.
    return [630762, 'ชาวไร่', bill, 'โรงงาน', STATION, 46362, 1, 15.26, 5.82, 9.44, 9.63, 'ลย 1']


def scan_row(bill, price=1010, brake='', profit=''):
    return [630762, bill, 46362, 1, 9.44, 9.63, 'ลย 1', '', '', price, brake] + [''] * 6 + [profit, ''] + [bill, 'OK']


class SheetSyncTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        app = create_app(Path(temp.name)/'test.sqlite3')
        self.store, self.office, self.ops = app.config['STORE'], app.config['OFFICE'], app.config['OPS']
        self.lock = app.config['REQUEST_LOCK']

    def sync(self, bills, scans, **limits):
        tables = {'DataBase': [[], HEADER] + [bill_row(b) for b in bills],
                  'BillIndex': [['BillNumber', 'RowInDB']],
                  STATION: [SCAN_HEADER] + scans}
        return sync_once(self.store, self.office, self.ops, self.lock, tables, **limits)

    def entries(self):
        with self.store.connect() as db:
            return {r['bill']: dict(r) for r in db.execute('SELECT * FROM entries')}

    def count(self, table):
        with self.store.connect() as db:
            return db.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0]

    def test_mirrors_sheet_and_keeps_paid_entries(self):
        result = self.sync(['T041/1', 'T041/2'], [scan_row('T041/1'), scan_row('T041/2', 1200, 50)])
        self.assertEqual(result['entries']['added'], 2)
        entry = self.entries()['T041/1']
        self.assertEqual((entry['status'], entry['price'], entry['bill_date']), ('OK', 1010, '2026-12-06'))
        self.assertEqual(self.entries()['T041/2']['brake'], 50)

        imports, history = self.count('office_imports'), self.count('history')
        self.assertEqual(self.sync(['T041/1', 'T041/2'], [scan_row('T041/1'), scan_row('T041/2', 1200, 50)]), {})
        self.assertEqual((self.count('office_imports'), self.count('history')), (imports, history))

        with self.store.connect() as db:
            db.execute("UPDATE entries SET paid=1,paid_amount=1 WHERE bill='T041/2'")
        result = self.sync(['T041/1', 'T041/2'], [scan_row('T041/1', 1100, 20), scan_row('T041/2', 900)])
        self.assertEqual(result['entries'], dict(added=0, updated=1, deleted=0))
        entries = self.entries()
        self.assertEqual((entries['T041/1']['price'], entries['T041/1']['brake']), (1100, 20))
        self.assertEqual((entries['T041/2']['price'], entries['T041/2']['brake']), (1200, 50))

        self.sync(['T041/1', 'T041/2'], [])
        self.assertEqual(list(self.entries()), ['T041/2'])

    def test_lowest_duplicate_row_wins(self):
        rows = [bill_row('T041/1'), bill_row('T041/2'), bill_row('T041/1')]
        rows[2][10] = 11.03
        result = sync_once(self.store, self.office, self.ops, self.lock, {'DataBase': [HEADER] + rows})
        self.assertNotIn('warnings', result)
        with self.store.connect() as db:
            data = {r['bill']: r['data'] for r in db.execute('SELECT * FROM bills')}
        self.assertEqual(set(data), {'T041/1', 'T041/2'})
        self.assertIn('11.03', data['T041/1'])

    def test_profit_comes_from_sheet_column_r(self):
        self.sync(['T041/1', 'T041/2'], [scan_row('T041/1', profit=-123.45), scan_row('T041/2', profit=100)])
        self.assertAlmostEqual(self.store.dashboard()['totals']['profit'], -23.45)
        self.sync(['T041/1', 'T041/2'], [scan_row('T041/1', profit=50), scan_row('T041/2', profit=100)])
        self.assertEqual(self.store.dashboard()['totals']['profit'], 150)
        with self.store.connect() as db:
            row = db.execute("SELECT * FROM entries WHERE bill='T041/1'").fetchone()
            self.assertEqual(self.store.entry_view(row, self.store.factory_rate(db, row['bill_date']))['profit'], 50)

    def test_large_deletes_and_missing_bills_need_review(self):
        bills = [f'T041/{n}' for n in range(1, 4)]
        self.sync(bills, [scan_row(b) for b in bills])
        result = self.sync(bills[:1], [], max_missing=1, max_delete=1)
        self.assertEqual(len(result['warnings']), 2)
        self.assertEqual(len(self.entries()), 3)
        self.assertEqual(self.count('bills'), 3)


if __name__ == '__main__':
    unittest.main()
