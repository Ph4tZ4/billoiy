import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

import openpyxl

from app.server import create_app


def record(bill, day='2026-10-01', station='สถานี 041', grade=1, oil=100, liters=4):
    return [101,'ตัวอย่าง',bill,'โรงงาน',station,day,grade,12,2,10,10,'รถ',oil,liters]


def workbook(rows, good_header=True):
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = 'DataBase'
    sheet.append([
        '', 'ชื่อ - สกุล', 'เลขที่บิลรับอ้อย', 'โรงงานที่รับซื้อ', 'จุดรับซื้อ', 'วันที่',
        'เกรดอ้อย', 'น้ำหนักรวม', 'น้ำหนักรถบรรทุก', 'น้ำหนักอ้อยสุทธิ' if good_header else 'ผิดคอลัมน์',
        'CCS', 'ทะเบียนรถบรรทุก', 'ราคาน้ำมันรวม', 'จำนวนน้ำมัน(ลิตร)',
    ])
    for row in rows:
        sheet.append(row)
    output = io.BytesIO()
    book.save(output)
    book.close()
    return output.getvalue()


class OfficeWorkflowTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)/'test.sqlite3'
        self.app = create_app(self.path)
        self.client = self.app.test_client()
        self.headers = {'X-App-Token':self.app.config['TOKEN']}

    def post(self, path, **data):
        return self.client.post(path,json=data,headers=self.headers)

    def preview(self, raw, date='2026-10-01T18:00', name='office.xlsx'):
        return self.client.post('/api/import/preview',headers=self.headers,
                                data={'file':(io.BytesIO(raw),name),'sent_at':date})

    def import_rows(self, *rows, sent_at='2026-10-01T18:00'):
        result = self.preview(workbook(rows),sent_at)
        self.assertEqual(result.status_code,200,result.json)
        confirmed = self.post('/api/import',token=result.json['token'])
        self.assertEqual(confirmed.status_code,200,confirmed.json)
        return confirmed.json

    def set_rate(self, price, at='2026-10-01T00:00', **scope):
        result = self.post('/api/purchase-rates',starts_at=at,price=price,**scope)
        self.assertEqual(result.status_code,200,result.json)

    def scan(self, bill, **data):
        result = self.post('/api/scan',bill=bill,**data)
        self.assertEqual(result.status_code,200,result.json)
        return result.json

    def detail(self, entry):
        return self.client.get('/api/detail',query_string={'id':entry}).json['entry']

    def pay(self, entry, total):
        result = self.post('/api/payment',id=entry,paid=True,date='2026-10-03',expected_amount=total)
        self.assertEqual(result.status_code,200,result.json)

    def test_review_full_file_and_preserve_paid_amount(self):
        paid_bill, open_bill, gone_bill, never_scanned = ['TEST041/'+str(i) for i in range(1,5)]
        new_bill = 'TEST041/5'
        self.import_rows(*map(record,(paid_bill,open_bill,gone_bill,never_scanned)))
        self.set_rate(1000)
        paid = self.scan(paid_bill)
        self.pay(paid['id'],9900)
        unpaid = self.scan(open_bill)
        gone = self.scan(gone_bill)

        new_file = workbook([record(paid_bill,oil=300,liters=12),record(open_bill,oil=300),
                             record(new_bill,station='แก้ชื่อสถานี')])
        response = self.preview(new_file,'2026-10-02T18:00')
        draft = response.json
        self.assertEqual(draft['counts'],dict(added=1,changed=2,missing=2))
        changes = self.client.get('/api/import/preview',query_string={'token':draft['token'],'kind':'changed'}).json
        self.assertIn(dict(field='ราคาน้ำมันรวม',before=100,after=300),changes['items'][0]['fields'])
        self.assertEqual(self.detail(unpaid['id'])['amount'],9900)
        self.assertEqual(self.post('/api/import',token=draft['token']).status_code,200)
        self.assertEqual(self.detail(unpaid['id'])['amount'],9700)
        self.assertEqual(self.detail(gone['id'])['status'],'ไม่พบข้อมูล')
        self.assertIsNone(self.detail(gone['id'])['amount'])
        self.assertIn('ล่าสุด',self.post('/api/scan',bill=never_scanned).json['error'])
        paid_after = self.detail(paid['id'])
        self.assertEqual([paid_after[k] for k in ['amount','paid_amount','current_amount','difference']],
                         [9900,9900,9700,-200])
        self.assertEqual(paid_after['payment_snapshot']['oil'],100)
        self.assertEqual(self.post('/api/payment',id=unpaid['id'],paid=True,date='2026-10-03',expected_amount=9900).status_code,400)

        dashboard = self.client.get('/api/dashboard').json['totals']
        self.assertEqual((dashboard['paid_money'],dashboard['unpaid_money'],dashboard['payment_difference']),
                         (9900,9700,-200))
        with closing(openpyxl.load_workbook(io.BytesIO(self.client.get('/api/report').data))) as report:
            sheet = report['รายการรับอ้อย']
            headings = [cell.value for cell in sheet[1]]
            by_bill = {row[2]:dict(zip(headings,row)) for row in sheet.iter_rows(min_row=2,values_only=True)}
            self.assertEqual(by_bill[paid_bill]['ยอดจ่ายจริง'],9900)
            self.assertEqual(by_bill[paid_bill]['ยอดคำนวณล่าสุด'],9700)
            self.assertEqual(by_bill[paid_bill]['ส่วนต่าง'],-200)

    def test_draft_stale_duplicate_file_and_bad_header(self):
        raw = workbook([record('TEST041/1')])
        draft_a = self.preview(raw).json
        draft_b = self.preview(workbook([record('TEST041/2')]),'2026-10-02T08:00').json
        self.assertEqual(self.post('/api/import',token=draft_a['token']).status_code,200)
        self.assertEqual(self.post('/api/import',token=draft_b['token']).status_code,409)
        self.assertTrue(self.post('/api/import',token=draft_a['token']).json['already_imported'])
        self.assertTrue(self.preview(raw,'2026-10-03T08:00').json['already_imported'])
        self.assertEqual(self.preview(workbook([record('TEST041/2')]),'2026-09-29T08:00').status_code,409)
        self.assertEqual(self.preview(workbook([record('TEST041/2')],False),'2026-10-02T08:00').status_code,400)
        conflicting = workbook([record('TEST041/3'),record('test041/3',oil=900)])
        self.assertEqual(self.preview(conflicting,'2026-10-02T08:00').status_code,400)
        self.assertEqual(self.preview(b'bad excel','2026-10-02T08:00').status_code,400)
        self.assertEqual(self.client.get('/api/state').json['db_count'],1)
        self.assertEqual(self.client.get('/api/state').json['office']['sent_at'],'2026-10-01T18:00:00')

    def test_scope_overlap_intraday_paper_time_and_date_correction(self):
        self.import_rows(record('TEST041/1'),record('TEST041/2'),record('TEST042/3',grade=2),
                         record('TEST041/4',day='2026-09-30'),record('TEST041/5',grade=2))
        self.set_rate(800,'2026-09-01T00:00')
        self.set_rate(900,station_code='041')
        self.set_rate(850,grade='1.0')
        overlap = self.scan('TEST041/1',price=1)
        self.assertEqual(overlap['status'],'รอตรวจราคา')
        self.assertIn('ทับกัน',overlap['hold_reason'])
        self.set_rate(1000,station_code='041',grade='1')
        self.assertEqual(self.detail(overlap['id'])['price'],1000)
        self.set_rate(1200,'2026-10-01T12:00',station_code='041',grade='1')
        self.assertEqual(self.detail(overlap['id'])['status'],'รอเวลาออกบิล')
        second = self.scan('TEST041/2')
        self.assertEqual(second['status'],'รอเวลาออกบิล')
        for entry, clock, price in [(overlap,'11:59:59',1000),(second,'12:00',1200)]:
            result = self.post('/api/entries/issued-time',id=entry['id'],time=clock,bill_date='2026-10-01')
            self.assertEqual(result.status_code,200,result.json)
            self.assertEqual(result.json['entry']['price'],price)
            self.assertTrue(any(h['action']=='paper_time' and 'บิลกระดาษ' in h['after_data'] for h in result.json['history']))
        self.assertEqual(self.scan('TEST042/3')['price'],800)
        self.assertEqual(self.scan('TEST041/4')['price'],800)
        self.assertEqual(self.scan('TEST041/5')['price'],900)
        self.import_rows(record('TEST041/1',day='2026-10-02'),sent_at='2026-10-02T04:00')
        corrected = self.detail(overlap['id'])
        self.assertIsNone(corrected['issued_at'])
        self.assertEqual(corrected['price'],1200)
        self.assertEqual(self.post('/api/entries/issued-time',id=overlap['id'],time='11:59',bill_date='2026-10-01').status_code,400)

    def test_fuel_incomplete_retry_and_duplicate_after_station_rename(self):
        self.set_rate(1000)
        self.assertEqual(self.post('/api/scan',bill='test041/1').status_code,400)
        self.import_rows(record('TEST041/1',oil=None,liters=4))
        failures = self.client.get('/api/operations').json['failed']
        result = self.post('/api/failed/retry',id=failures[0]['id'])
        self.assertEqual(result.json['status'],'รอตรวจค่าน้ำมัน')
        self.assertIsNone(result.json['amount'])
        first = result.json
        self.assertEqual(self.post('/api/payment',id=first['id'],date='2026-10-03',paid=True).status_code,400)
        self.import_rows(record('TEST041/1',station='แก้ชื่อสถานี',oil=250),sent_at='2026-10-02T04:00')
        original = self.scan(' test041/1 ')
        self.assertTrue(original['saved'])
        self.assertEqual(original['id'],first['id'])
        self.assertEqual((original['station'],original['amount']),('แก้ชื่อสถานี',9750))
        self.assertEqual(self.client.get('/api/state').json['totals']['count'],1)
        self.assertEqual(self.client.get('/api/operations').json['failed'],[])

    def test_upgrade_preserves_historical_evidence_and_flags_duplicates(self):
        path = Path(self.temp.name)/'legacy.sqlite3'
        with closing(sqlite3.connect(path)) as db:
            db.executescript("""
                CREATE TABLE entries (id INTEGER PRIMARY KEY,station TEXT,bill TEXT,data TEXT,price REAL,brake REAL,
                    status TEXT,run INTEGER,created TEXT,paid INTEGER,paid_date TEXT);
                CREATE TABLE history (id INTEGER PRIMARY KEY,entry_id INTEGER,action TEXT,before_data TEXT,after_data TEXT,created TEXT);
            """)
            for index, bill, paid in [(1,'TEST041/1',1),(2,'TEST041/2',1),(3,'TEST041/2',0)]:
                data = json.dumps([101,bill,'2026-10-01',1,10,10,'รถ',300,4])
                evidence = json.dumps([101,bill,'2026-10-01',1,10,10,'รถ',100,4])
                db.execute('INSERT INTO entries VALUES(?,?,?,?,1000,0,\'OK\',1,NULL,?,?)',
                           (index,str(index),bill,data,paid,'2026-10-02' if paid else None))
                if index==1:
                    db.execute("INSERT INTO history VALUES(1,1,'payment',NULL,?,NULL)",
                               (json.dumps(dict(bill=bill,paid=1,paid_date='2026-10-02',data=evidence,price=1000,brake=0)),))
            db.commit()
        app = create_app(path)
        client = app.test_client()
        ops = app.config['OPS']
        self.assertEqual(ops.detail(1)['entry']['paid_amount'],9900)
        self.assertTrue(ops.detail(2)['entry']['payment_review'])
        self.assertEqual(ops.detail(3)['entry']['status'],'รอตรวจบิลซ้ำ')
        self.assertEqual(client.get('/api/dashboard').json['totals']['paid_money'],9900)
        backups = list((path.parent/'backups').glob('*-before-upgrade.sqlite3'))
        self.assertEqual(len(backups),1)
        with closing(sqlite3.connect(backups[0])) as backup:
            self.assertNotIn('workflow',[row[1] for row in backup.execute('PRAGMA table_info(entries)')])


if __name__=='__main__':
    unittest.main()
