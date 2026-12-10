import io
import json
import tempfile
import unittest
from pathlib import Path
import openpyxl
from app.server import create_app

class OperationsTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name)/'db.sqlite3'
        self.app=create_app(self.path);self.store=self.app.config['STORE'];self.ops=self.app.config['OPS'];self.client=self.app.test_client();self.headers={'X-App-Token':self.app.config['TOKEN']}
        with self.store.connect() as db:
            for bill,day,price in [('A/1','2025-12-04',1000),('A/2','2026-01-04',0),('A/3','2026-01-05',800)]:
                data=json.dumps([9,bill,day,1,10,10,'รถ',0,0]);db.execute('INSERT INTO bills VALUES(?,?,?)',(bill,'สถานี A',data));db.execute('INSERT INTO entries(station,bill,data,price,run) VALUES(?,?,?,?,?)',('สถานี A',bill,data,price,int(bill[-1])))
    def tearDown(self):self.tmp.cleanup()
    def post(self,path,data):return self.client.post(path,json=data,headers=self.headers)
    def test_unpriced_profit_and_date_rates(self):
        t=self.store.dashboard()['totals'];self.assertEqual(t['profit'],-200);self.assertEqual(t['pending_weight'],10)
        self.assertIsNone(self.ops.detail(2)['entry']['profit'])
        self.ops.save_rate('2570','2026-01-01',1000,60)
        self.assertEqual(self.ops.detail(1)['entry']['factory_price'],890)
        self.assertEqual(self.ops.detail(3)['entry']['profit'],2000)
        self.assertEqual(self.store.dashboard()['totals']['profit'],900)
        self.assertEqual(sum(r['profit'] or 0 for r in self.ops.filtered({})),900)
    def test_bulk_preview_stale_guard_commit_and_history(self):
        payload=dict(filters={'start':'2026-01-01'},price=900,brake=0)
        preview=self.post('/api/bulk-price',payload).json;self.assertEqual(preview['count'],2)
        self.assertEqual(self.ops.detail(2)['entry']['price'],0)
        self.ops.change(3,price=850,brake=0)
        self.assertEqual(self.post('/api/bulk-price',{**payload,'commit':True,'signature':preview['signature']}).status_code,400)
        preview=self.post('/api/bulk-price',payload).json
        self.assertEqual(self.post('/api/bulk-price',{**payload,'commit':True,'signature':preview['signature']}).status_code,200)
        self.assertEqual(self.ops.detail(1)['entry']['price'],1000)
        self.assertEqual(self.ops.detail(2)['entry']['price'],900)
        self.assertEqual(len([h for h in self.ops.history() if h['action']=='bulk_update']),2)
        self.assertTrue(any('before-bulk' in x['name'] for x in self.ops.backups()))
    def test_backup_restore_delete_undo(self):
        name=self.ops.backup();self.ops.change(1,price=1200,brake=0);self.ops.restore(name)
        self.assertEqual(self.ops.detail(1)['entry']['price'],1000)
        self.assertTrue(any('before-restore' in b['name'] for b in self.ops.backups()))
        self.ops.change(1,delete=True);history=self.ops.history()[0];self.ops.undo_delete(history['id'])
        self.assertEqual(self.ops.detail(1)['entry']['price'],1000)
        with self.assertRaises(ValueError):self.ops.undo_delete(history['id'])
        with self.assertRaises(ValueError):self.ops.restore('../db.sqlite3')
    def test_payment_and_failed_retry(self):
        self.assertEqual(self.post('/api/payment',{'id':2,'paid':True,'date':'2026-01-10'}).status_code,400)
        self.assertEqual(self.post('/api/payment',{'id':1,'paid':True,'date':'2026-01-10'}).status_code,200)
        t=self.store.dashboard()['totals'];self.assertEqual(t['paid_money'],10000);self.assertEqual(t['unpaid_money'],8000)
        self.assertEqual(self.post('/api/scan',{'bill':'missing/4','price':900,'brake':0}).status_code,400)
        failure=self.ops.failed()[0];self.assertEqual(failure['bill'],'missing/4')
        with self.store.connect() as db:db.execute('INSERT INTO bills VALUES(?,?,?)',('missing/4','สถานี A',json.dumps([1,'missing/4','2026-01-01',1,1,10,'x',0,0])))
        self.assertEqual(self.post('/api/failed/retry',{'id':failure['id']}).status_code,200)
        self.assertEqual(self.ops.failed(),[])
    def test_filtered_excel_report_and_text_safety(self):
        with self.store.connect() as db:db.execute('UPDATE entries SET station=? WHERE id=3',('=HYPERLINK("bad")',))
        response=self.client.get('/api/report?start=2026-01-01&grade=1')
        self.assertEqual(response.status_code,200)
        workbook=openpyxl.load_workbook(io.BytesIO(response.data));sheet=workbook['รายการรับอ้อย'];self.assertEqual(sheet.max_row,3)
        station=sheet['A2'];self.assertEqual(station.data_type,'s');self.assertTrue(station.value.startswith('='))
        self.assertEqual(workbook['สรุป']['B3'].value,2)
        self.assertEqual(sum(row[15].value or 0 for row in list(sheet)[1:]),workbook['สรุป']['B6'].value)

if __name__=='__main__':unittest.main()
