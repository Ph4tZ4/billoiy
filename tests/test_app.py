import io
import tempfile
import unittest
from pathlib import Path
import openpyxl
from app.core import Store, amount
from app.server import create_app

class WorkflowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name)
        self.book = self.path/'input.xlsx'
        w = openpyxl.Workbook(); s = w.active; s.title='DataBase'
        s.append(['โควตา','ชื่อ','เลขบิล','โรงงาน','สถานี','วันที่','เกรด','รวม','รถ','สุทธิ','CCS','ทะเบียน','น้ำมัน','ลิตร'])
        s.append([101,'คน','CR123/10','โรงงาน','สถานีหนึ่ง','2026-10-01',1,20,5,15,10,'ทะเบียน',100,3])
        s.append([102,'คน','CR000/2','โรงงาน','โรงงาน','วันนี้',2,8,3,5,9,'ทะเบียน',None,None])
        t=w.create_sheet('สถานีหนึ่ง');t.append([]);t.append(['header']);t.append([101,'CR123/10','วันนี้',1,15,10,'ทะเบียน',100,3,1000,20,None,None,None,None,None,None,None,None,'CR123/10'])
        w.save(self.book);w.close()
        self.store=Store(self.path/'db.sqlite3')
        self.store.import_excel(self.book)

    def tearDown(self):
        self.tmp.cleanup()

    def test_scan_mapping_duplicate_and_money(self):
        self.assertEqual(self.store.state()['stations'],[])
        r=self.store.scan('CR123/10',1000,20)
        self.assertEqual(r['station'],'สถานีหนึ่ง')
        self.assertEqual(self.store.state()['stations'],['สถานีหนึ่ง'])
        entry=self.store.state()['entries'][0]
        self.assertEqual(entry['data'],[101,'CR123/10','2026-10-01',1,15,10,'ทะเบียน',100,3])
        self.assertEqual(entry['amount'],14920)
        with self.assertRaisesRegex(ValueError,'ซ้ำ'):self.store.scan('CR123/10')
        self.store.update(r['id'],1100,30)
        self.assertEqual(self.store.state()['entries'][0]['amount'],16430)
        self.store.delete(r['id']);self.store.scan('CR123/10')
        self.store.delete(self.store.state()['entries'][0]['id'])
        qr=self.store.scan('https://example.com/bill?foo=1&n=cr123%2F10&x=2',1000,20)
        self.assertEqual(qr['bill'],'CR123/10')
        self.assertEqual(qr['station'],'สถานีหนึ่ง')

    def test_factory_invalid_not_found_and_rounding(self):
        self.assertEqual(self.store.scan('CR000/2')['station'],'รวมโรงงาน')
        for bill in ['bad','CR123/unknown','CR123/a/b']:
            with self.assertRaises(ValueError):self.store.scan(bill)
        with self.assertRaises(ValueError):self.store.scan('CR123/10','nan')
        self.assertEqual(amount([0,0,0,0,1,0,0,0,0], '1.005',0),1.01)

    def test_reimport_preserves_entries_and_transaction(self):
        self.store.import_excel(self.book,True)
        self.store.import_excel(self.book,True)
        self.assertEqual(self.store.state()['totals']['count'],1)
        self.assertEqual(self.store.state()['entries'][0]['amount'],14920)
        invalid=self.path/'empty.xlsx';w=openpyxl.Workbook();w.active.title='DataBase';w.save(invalid);w.close()
        with self.assertRaises(ValueError):self.store.import_excel(invalid)
        self.assertEqual(self.store.state()['db_count'],2)
        self.assertEqual(self.store.recheck(),1)

    def test_api_and_export(self):
        app=create_app(self.path/'db.sqlite3');client=app.test_client();token=app.config['TOKEN']
        self.assertEqual(client.post('/api/scan',json={'bill':'CR123/10'}).status_code,403)
        rate=client.post('/api/purchase-rates',json={'starts_at':'2026-10-01T00:00','price':1000},headers={'X-App-Token':token})
        self.assertEqual(rate.status_code,200)
        res=client.post('/api/scan',json={'bill':'CR123/10','price':1,'brake':20},headers={'X-App-Token':token})
        self.assertEqual(res.status_code,200)
        self.assertIn('CR123/10',client.get('/api/export').data.decode('utf-8-sig'))
        with client.get('/') as res:
            self.assertEqual(res.status_code,200)
        self.assertEqual(client.get('/api/state?station=สถานีหนึ่ง').json['totals']['money'],14920)
        self.assertEqual(client.get('/api/state?quick=unpaid').json['totals']['count'],1)
        self.assertEqual(client.get('/api/state?quick=paid').json['totals']['count'],0)
        self.assertEqual(client.get('/api/state?quick=attention').json['totals']['count'],0)
        self.assertEqual(client.get('/api/state?quick=unassigned').json['totals']['count'],1)
        self.assertEqual(client.get('/api/state').json['failed_count'],0)

if __name__=='__main__':unittest.main()
