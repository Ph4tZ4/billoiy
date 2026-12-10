import io
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

import openpyxl

from app.core import Store
from app.server import create_app


def make_workbook(rows):
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = 'DataBase'
    sheet.append([
        'Quota No.', 'ชื่อ - สกุล', 'เลขที่บิลรับอ้อย', 'โรงงานที่รับซื้อ', 'จุดรับซื้อ', 'วันที่',
        'เกรดอ้อย', 'น้ำหนักรวม', 'น้ำหนักรถบรรทุก', 'น้ำหนักอ้อยสุทธิ', 'CCS',
        'ทะเบียนรถบรรทุก', 'ราคาน้ำมันรวม', 'จำนวนน้ำมัน(ลิตร)',
    ])
    for row in rows:
        sheet.append(row)
    output = io.BytesIO()
    book.save(output)
    book.close()
    return output.getvalue()


def bill_row(bill, plate, day='2026-12-06', station='สถานี 065', grade=1):
    return [630762, 'ชาวไร่', bill, 'มิตรภูหลวง', station, day, grade, 15, 5, 10, 10, plate, 0, 0]


class CustomersAndPricingTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'cane.sqlite3'
        self.app = create_app(self.path)
        self.client = self.app.test_client()
        self.headers = {'X-App-Token': self.app.config['TOKEN']}

    def post(self, url, **data):
        return self.client.post(url, json=data, headers=self.headers)

    def import_bills(self, *rows, sent_at='2026-12-06T18:00'):
        raw = make_workbook(rows)
        preview = self.client.post(
            '/api/import/preview',
            headers=self.headers,
            data={'file': (io.BytesIO(raw), 'office.xlsx'), 'sent_at': sent_at},
        )
        self.assertEqual(preview.status_code, 200, preview.json)
        commit = self.post('/api/import', token=preview.json['token'])
        self.assertEqual(commit.status_code, 200, commit.json)

    def test_pricing_precedence_family_location_manual_and_search(self):
        self.import_bills(
            bill_row('CR065/1', 'ลย 11-5100'),
            bill_row('CR065/2', 'ลย  11-5101'),
            bill_row('CR065/3', 'ลย 22-0001'),
            bill_row('CR065/4', 'ลย 33-0001'),
            bill_row('CR065/5', 'ลย 99-9999'),
        )

        # Create owners: boss + driver in same family + far-location owner.
        boss = self.post(
            '/api/customers',
            name='เสี่ยสมชาย',
            family='บ้านเสี่ยสมชาย',
            aliases='เจ๊แดง, เสี่ยชาย',
            location='อ.ด่านซ้าย จ.เลย',
        ).json['customer']
        driver = self.post(
            '/api/customers',
            name='นายเอ',
            family='บ้านเสี่ยสมชาย',
            location='อ.ด่านซ้าย จ.เลย',
        ).json['customer']
        far = self.post(
            '/api/customers',
            name='นายไกล',
            location='อ.ด่านซ้าย จ.เลย',
        ).json['customer']

        # 1 owner with multiple trucks + duplicate plate guard + reassign.
        self.assertEqual(self.post('/api/vehicles', plate='ลย 11-5100', customer_id=boss['id'], driver_name='คนขับ1').status_code, 200)
        self.assertEqual(self.post('/api/vehicles', plate='ลย11-5101', customer_id=boss['id'], driver_name='คนขับ2').status_code, 200)
        self.assertEqual(self.post('/api/vehicles', plate='ลย 22-0001', customer_id=driver['id']).status_code, 200)
        self.assertEqual(self.post('/api/vehicles', plate='ลย 33-0001', customer_id=far['id']).status_code, 200)
        conflict = self.post('/api/vehicles', plate='ลย 11-5100', customer_id=driver['id'])
        self.assertEqual(conflict.status_code, 400)
        self.assertIn('ผูกอยู่กับ', conflict.json['error'])

        # Set tiered rates at the exact same timestamp.
        at = '2026-12-06T00:00'
        self.assertEqual(self.post('/api/purchase-rates', starts_at=at, price=900).status_code, 200)
        self.assertEqual(self.post('/api/purchase-rates', starts_at=at, price=950, target_type='location', target_value='อ.ด่านซ้าย จ.เลย').status_code, 200)
        self.assertEqual(self.post('/api/purchase-rates', starts_at=at, price=1000, target_type='family', target_value='บ้านเสี่ยสมชาย').status_code, 200)
        self.assertEqual(self.post('/api/purchase-rates', starts_at=at, price=1050, target_type='customer', target_value=boss['id']).status_code, 200)

        e1 = self.post('/api/scan', bill='CR065/1').json
        e2 = self.post('/api/scan', bill='CR065/2').json
        e3 = self.post('/api/scan', bill='CR065/3').json
        e4 = self.post('/api/scan', bill='CR065/4').json
        e5 = self.post('/api/scan', bill='CR065/5').json

        self.assertEqual((e1['price'], e2['price'], e3['price'], e4['price'], e5['price']), (1050, 1050, 1000, 950, 900))
        self.assertEqual(e1['owner']['name'], 'เสี่ยสมชาย')
        self.assertEqual(e2['owner']['driver_name'], 'คนขับ2')

        # General intraday change at 12:00 affects unregistered truck, not customer with own rate.
        self.assertEqual(self.post('/api/purchase-rates', starts_at='2026-12-06T12:00', price=920).status_code, 200)
        self.assertEqual(self.client.get('/api/detail', query_string={'id': e1['id']}).json['entry']['status'], 'OK')
        self.assertEqual(self.client.get('/api/detail', query_string={'id': e5['id']}).json['entry']['status'], 'รอเวลาออกบิล')

        # Per-bill manual override beats all rules and survives repricing; clearing reverts to location rate.
        self.assertEqual(self.post('/api/update', id=e4['id'], brake=50, manual_price=1120, manual_note='ตกลงพิเศษ').status_code, 200)
        d4 = self.client.get('/api/detail', query_string={'id': e4['id']}).json['entry']
        self.assertEqual((d4['price'], d4['amount'], d4['manual_note']), (1120, 11250, 'ตกลงพิเศษ'))
        self.assertEqual(self.post('/api/purchase-rates', starts_at=at, price=960, target_type='location', target_value='อ.ด่านซ้าย จ.เลย').status_code, 200)
        self.assertEqual(self.client.get('/api/detail', query_string={'id': e4['id']}).json['entry']['price'], 1120)
        self.assertEqual(self.post('/api/update', id=e4['id'], brake=50, clear_manual_price=True).status_code, 200)
        self.assertEqual(self.client.get('/api/detail', query_string={'id': e4['id']}).json['entry']['price'], 960)

        # Paid bill cannot be manually repriced.
        self.assertEqual(self.post('/api/payment', id=e1['id'], paid=True, date='2026-12-06', expected_amount=10500).status_code, 200)
        self.assertEqual(self.post('/api/update', id=e1['id'], brake=0, manual_price=1200).status_code, 400)

        # Search by boss alias (เจ๊แดง), family, driver, and location.
        by_alias = self.client.get('/api/state', query_string={'search': 'เจ๊แดง'}).json
        self.assertEqual({e['bill'] for e in by_alias['entries']}, {'CR065/1', 'CR065/2'})
        by_family = self.client.get('/api/state', query_string={'search': 'บ้านเสี่ยสมชาย'}).json
        self.assertEqual({e['bill'] for e in by_family['entries']}, {'CR065/1', 'CR065/2', 'CR065/3'})
        by_loc = self.client.get('/api/state', query_string={'search': 'ด่านซ้าย'}).json
        self.assertEqual(by_loc['totals']['count'], 4)

        # Excel report includes owner, family, location, driver.
        with closing(openpyxl.load_workbook(io.BytesIO(self.client.get('/api/report').data))) as book:
            sheet = book['รายการรับอ้อย']
            heads = [c.value for c in sheet[1]]
            rows = {r[2]: dict(zip(heads, r)) for r in sheet.iter_rows(min_row=2, values_only=True)}
            self.assertEqual(rows['CR065/1']['เจ้าของรถ'], 'เสี่ยสมชาย')
            self.assertEqual(rows['CR065/1']['ครอบครัว / กลุ่ม'], 'บ้านเสี่ยสมชาย')
            self.assertEqual(rows['CR065/1']['พื้นที่'], 'อ.ด่านซ้าย จ.เลย')
            self.assertEqual(rows['CR065/1']['คนขับ'], 'คนขับ1')

        # Deleting customer rate falls back to family rate (1000).
        rates = self.client.get('/api/purchase-rates').json['rates']
        cust_rate = next(r for r in rates if r['target_type'] == 'customer')
        self.assertEqual(self.post('/api/purchase-rates/delete', id=cust_rate['id']).status_code, 200)
        self.assertEqual(self.client.get('/api/detail', query_string={'id': e2['id']}).json['entry']['price'], 1000)

        # Auth guard on new endpoints.
        self.assertEqual(self.client.post('/api/customers', json={'name': 'x'}).status_code, 403)
        self.assertEqual(self.client.post('/api/vehicles', json={'plate': 'a', 'customer_id': 1}).status_code, 403)

    def test_legacy_purchase_rates_schema_migrates_without_data_loss(self):
        legacy = Path(self.temp.name) / 'legacy.sqlite3'
        with closing(sqlite3.connect(legacy)) as db:
            db.executescript('''
                CREATE TABLE purchase_rates(
                    id INTEGER PRIMARY KEY,
                    station_code TEXT NOT NULL,
                    grade TEXT NOT NULL,
                    starts_at TEXT NOT NULL,
                    price REAL NOT NULL,
                    UNIQUE(station_code,grade,starts_at)
                );
                INSERT INTO purchase_rates(id,station_code,grade,starts_at,price)
                VALUES(7,'','1','2026-10-01T00:00:00',900);
            ''')
            db.commit()
        store = Store(legacy)
        with store.connect() as db:
            row = db.execute('SELECT * FROM purchase_rates WHERE id=7').fetchone()
            self.assertEqual((row['price'], row['target_type'], row['target_value']), (900, '', ''))
            # Can insert a targeted rate with identical (station_code, grade, starts_at).
            db.execute(
                'INSERT INTO purchase_rates(target_type,target_value,station_code,grade,starts_at,price) VALUES(?,?,?,?,?,?)',
                ('location', 'เลย', '', '1', '2026-10-01T00:00:00', 980),
            )
            self.assertEqual(db.execute('SELECT COUNT(*) FROM purchase_rates').fetchone()[0], 2)


if __name__ == '__main__':
    unittest.main()
