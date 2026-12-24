import json
import tempfile
import unittest
from pathlib import Path
from app.core import Store, bill_date
from app.server import create_app

class DashboardTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name)/'db.sqlite3'
        self.store = Store(self.path)
        with self.store.connect() as db:
            db.execute('INSERT INTO bills(bill,station,data) VALUES(?,?,?)',('C/5','สถานี C',json.dumps([9,'C/5','6 ธ.ค. 68',1,7,11,'กข 1234',80,2])))
            for bill,station,day,weight,ccs,price,status,grade in [
                ('A/1','สถานี A','4 ธ.ค. 68',10,10,1000,'OK',1),
                ('A/2','สถานี A','5 ธ.ค. 68',5,12,1200,'OK',2),
                ('B/3','สถานี B','2025-12-05',20,8,0,'ไม่พบข้อมูล',1),
                ('B/4','สถานี B','อ่านไม่ได้',2,0,500,'OK',2)]:
                data=[1,bill,day,grade,weight,ccs,'รถ',100,3]
                db.execute('INSERT INTO entries(station,bill,data,price,status,run) VALUES(?,?,?,?,?,?)',(station,bill,json.dumps(data),price,status,1))
    def tearDown(self):
        self.tmp.cleanup()
    def test_dates_and_migration(self):
        self.assertEqual(bill_date('4 ธ.ค. 68'),'2025-12-04')
        self.assertEqual(bill_date('5 ม.ค. 2569'),'2026-01-05')
        self.assertEqual(bill_date('2026-01-05 00:00:00'),'2026-01-05')
        self.assertIsNone(bill_date('31 ก.พ. 69'))
        Store(self.path)
        with self.store.connect() as db:
            db.execute("UPDATE entries SET data=? WHERE bill='B/4'",(json.dumps([1,'B/4','6 ธ.ค. 68',2,2,0,'รถ',100,3]),))
        self.assertEqual(self.store.dashboard()['totals']['undated'],0)
    def test_totals_weighted_average_and_reconciliation(self):
        result=self.store.dashboard();t=result['totals']
        self.assertEqual(t['count'],4)
        self.assertEqual(t['weight'],37)
        self.assertEqual(t['money'],16600)
        self.assertEqual(t['ok_rate'],75)
        self.assertEqual(t['unpriced'],1)
        self.assertEqual(t['undated'],1)
        self.assertAlmostEqual(t['avg_price'],17000/37)
        self.assertAlmostEqual(t['avg_ccs'],320/35)
        self.assertEqual(sum(s['money'] for s in result['stations']),t['money'])
        self.assertEqual(sum(s['weight'] for s in result['grades']),t['weight'])
        self.assertEqual(sum(s['count'] for s in result['daily']),3)
    def test_combined_filters_and_empty(self):
        result=self.store.dashboard(station='สถานี A',start='2025-12-05',end='2025-12-05',status='OK',grade='2')
        self.assertEqual(result['totals']['count'],1)
        self.assertEqual(result['totals']['money'],5900)
        self.assertEqual(self.store.dashboard(station='สถานี A\nสถานี B')['totals']['count'],4)
        self.assertEqual(self.store.dashboard(station='สถานี')['totals']['count'],0)
        self.assertEqual(len(self.store.dashboard_issues('not_found',station='สถานี A\nสถานี B')),1)
        self.assertEqual(self.store.dashboard(status='ไม่พบข้อมูล')['totals']['count'],1)
        result=self.store.dashboard(start='2026-01-01')
        self.assertEqual(result['totals']['count'],0)
        self.assertEqual(result['totals']['avg_price'],0)
        self.assertEqual(result['stations'],[])
        with self.assertRaises(ValueError):self.store.dashboard(start='2026-02-01',end='2026-01-01')
        with self.assertRaises(ValueError):self.store.dashboard(start='invalid')
    def test_api(self):
        client=create_app(self.path).test_client()
        self.assertEqual(client.get('/api/dashboard?grade=1').json['totals']['count'],2)
        self.assertEqual(client.get('/api/dashboard?start=invalid').status_code,400)
        preview=client.get('/api/bill?bill=C/5').json
        self.assertEqual(preview['station'],'สถานี C')
        self.assertFalse(preview['saved'])
        self.assertEqual(client.get('/api/bill?bill=ไม่มี').status_code,400)
        self.assertEqual(len(client.get('/api/dashboard/issues?issue=not_found').json['items']),1)
        self.assertEqual(client.get('/api/dashboard/issues?issue=unpriced').json['items'][0]['bill'],'B/3')
    def test_profit_reconciles_and_changes_with_price(self):
        totals=self.store.dashboard()['totals']
        self.assertAlmostEqual(totals['profit'],14596-16700)
        self.assertAlmostEqual(totals['profit_positive']-totals['loss'],totals['profit'])
        self.assertAlmostEqual(sum(r['profit'] for r in self.store.dashboard()['stations']),totals['profit'])
        rows=self.store.state()['entries']
        self.assertIsNone(next(r for r in rows if r['bill']=='B/3')['profit'])
        entry=next(r for r in rows if r['bill']=='A/1')
        self.assertEqual(entry['profit'],-1000)
        self.store.update(entry['id'],800,0)
        self.assertEqual(next(r for r in self.store.state()['entries'] if r['bill']=='A/1')['profit'],1000)

if __name__=='__main__':unittest.main()
