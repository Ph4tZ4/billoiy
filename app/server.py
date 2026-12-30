import threading
import hmac
import json
import csv
import io
import os
import secrets
import tempfile
import time
from pathlib import Path
from flask import Flask, jsonify, request, send_file, g, session
from .core import Store, HEADERS
from .office import ImportConflict, OfficeImports
from .operations import Operations
from .sharing import Sharing

def create_app(db_path=None, viewer_only=False, request_lock=None, web_host_mode=None):
    app = Flask(__name__, static_folder='static', static_url_path='')
    if web_host_mode is None:
        web_host_mode = os.environ.get('WEB_HOST_MODE', '').strip().lower() in ('1', 'true', 'yes', 'on')
    web_host_mode = bool(web_host_mode) and not viewer_only
    store = Store(db_path or Path(os.environ.get('CANE_DATA_DIR', Path.home()/'.cane2570'))/'cane.sqlite3')
    app.config['VIEWER_ONLY']=viewer_only
    app.config['WEB_HOST_MODE']=web_host_mode
    if viewer_only:
        from werkzeug.middleware.proxy_fix import ProxyFix
        app.wsgi_app=ProxyFix(app.wsgi_app,x_proto=1,x_host=1)
        app.config.update(SESSION_COOKIE_SECURE=True,SESSION_COOKIE_NAME='cane_internet_view')
    elif web_host_mode:
        from werkzeug.middleware.proxy_fix import ProxyFix
        app.wsgi_app=ProxyFix(app.wsgi_app,x_for=1,x_proto=1,x_host=1,x_prefix=1)
        cookie_secure=os.environ.get('BILLOIY_COOKIE_SECURE','1').strip().lower() not in ('0','false','no','off')
        app.config.update(SESSION_COOKIE_SECURE=cookie_secure,SESSION_COOKIE_NAME='billoiy_session')
    app.config['MAX_CONTENT_LENGTH'] = 200 * 1024 * 1024
    token = secrets.token_urlsafe(32)
    app.config['TOKEN'] = token
    app.config['STORE'] = store
    ops=Operations(store)
    app.config['OPS']=ops
    office=OfficeImports(store,ops)
    app.config['OFFICE']=office
    sharing=Sharing(app,store)
    app.config['SHARING']=sharing

    request_lock=request_lock or threading.RLock()
    app.config['REQUEST_LOCK']=request_lock
    sheet_id,sheet_key=os.environ.get('BILLOIY_SHEET_ID','').strip(),os.environ.get('GOOGLE_API_KEY','').strip()
    if web_host_mode and sheet_id and sheet_key:
        from .sheet_sync import start
        start(store,office,ops,request_lock,sheet_id,sheet_key)

    @app.teardown_request
    def unlock(error):
        if getattr(g,'locked',False):request_lock.release()

    @app.after_request
    def private_responses(response):
        if request.path.startswith('/api/') or request.path in ('/','/login'):
            response.headers['Cache-Control']='no-store'
        return response

    @app.before_request
    def guard():
        if request.path.startswith('/api/'):
            request_lock.acquire();g.locked=True
        denied=sharing.guard()
        if denied:return denied
        if request.method == 'POST' and request.path not in ('/api/login', '/api/logout'):
            expected_token = str(session.get('csrf_token') or '') if app.config.get('WEB_HOST_MODE') else token
            supplied_token = request.headers.get('X-App-Token') or ''
            if not expected_token or not hmac.compare_digest(supplied_token, expected_token):
                return jsonify(error='คำขอไม่ได้รับอนุญาต'), 403

    @app.errorhandler(ValueError)
    def invalid(error):
        return jsonify(error=str(error)), 400

    @app.errorhandler(ImportConflict)
    def import_conflict(error):
        return jsonify(error=str(error)), 409

    @app.errorhandler(413)
    def too_large(error):
        return jsonify(error='ไฟล์ใหญ่เกิน 200 MB'), 413

    @app.get('/')
    def index():
        return app.send_static_file('index.html')

    @app.get('/api/operations')
    def operations():
        return jsonify(backups=ops.backups(),rates=ops.rates(),failed=ops.failed(),history=ops.history())

    @app.post('/api/backup')
    def backup():return jsonify(name=ops.backup())

    @app.get('/api/backup/download')
    def backup_download():
        name=request.args.get('name','')
        if Path(name).name!=name or not (ops.folder/name).is_file():raise ValueError('ไม่พบไฟล์สำรอง')
        return send_file(ops.folder/name,as_attachment=True)

    @app.post('/api/restore')
    def restore():
        ops.restore(request.get_json()['name'])
        office.drafts.clear()
        return jsonify(ok=True)

    @app.post('/api/rates')
    def rates():
        d=request.get_json();ops.save_rate(d['season'],d['start'],d['base'],d['factor']);return jsonify(ok=True)

    @app.route('/api/purchase-rates', methods=['GET','POST'])
    def purchase_rates():
        if request.method == 'GET':
            return jsonify(ops.purchase_rates())
        data = request.get_json()
        return jsonify(ops.save_purchase_rate(data.get('station_code'),data.get('grade'),
                                              data.get('starts_at'),data.get('price'),
                                              data.get('target_type',''),data.get('target_value','')))

    @app.post('/api/purchase-rates/delete')
    def delete_purchase_rate():
        data = request.get_json()
        return jsonify(ops.delete_purchase_rate(data['id']))

    @app.route('/api/customers', methods=['GET','POST'])
    def customers():
        if request.method == 'GET':
            return jsonify(ops.customers())
        data = request.get_json()
        return jsonify(ops.save_customer(
            data.get('id'), data.get('name',''), data.get('family',''),
            data.get('aliases',''), data.get('location',''),
            data.get('phone',''), data.get('note',''),
        ))

    @app.post('/api/customers/delete')
    def delete_customer():
        data = request.get_json()
        return jsonify(ops.delete_customer(data['id']))

    @app.post('/api/vehicles')
    def save_vehicle():
        data = request.get_json()
        return jsonify(ops.save_vehicle(
            data.get('plate',''), data.get('customer_id'),
            data.get('driver_name',''), data.get('note',''),
            bool(data.get('allow_reassign', False)),
        ))

    @app.post('/api/vehicles/delete')
    def delete_vehicle():
        data = request.get_json()
        return jsonify(ops.delete_vehicle(data.get('plate','')))

    @app.post('/api/entries/issued-time')
    def issued_time():
        data = request.get_json()
        entry_id = int(data['id'])
        store.set_issued_time(entry_id,data.get('time'),data.get('bill_date'))
        return jsonify(ops.detail(entry_id))

    @app.get('/api/detail')
    def detail():return jsonify(ops.detail(int(request.args['id'])))

    @app.post('/api/payment')
    def payment():
        data = request.get_json()
        if not isinstance(data.get('paid'),bool):
            raise ValueError('กรุณาระบุสถานะการจ่าย')
        ops.change(int(data['id']),paid=data['paid'],paid_date=data.get('date'),
                   expected_amount=data.get('expected_amount'),verified_amount=data.get('verified_amount'))
        return jsonify(ok=True)

    @app.post('/api/undo-delete')
    def undo_delete():
        ops.undo_delete(int(request.get_json()['id']));return jsonify(ok=True)

    @app.post('/api/failed/retry')
    def failed_retry():
        d=request.get_json()
        with store.connect() as db:r=db.execute('SELECT * FROM failed_scans WHERE id=?',(int(d['id']),)).fetchone()
        if not r:raise ValueError('ไม่พบรายการ')
        return jsonify(store.scan(r['bill'],brake=r['brake'],managed=True))

    @app.post('/api/bulk-price')
    def bulk_price():
        d=request.get_json();return jsonify(ops.bulk(d.get('filters',{}),d['price'],d['brake'],d.get('commit',False),d.get('signature')))

    @app.get('/api/report')
    def report():
        # Reports are generated dynamically using the application's existing Excel dependency.
        from openpyxl import Workbook
        from openpyxl.styles import Font, PatternFill
        from openpyxl.utils import get_column_letter
        rows=ops.filtered(dict(request.args));book=Workbook(write_only=True);sheet=book.create_sheet('รายการรับอ้อย')
        from openpyxl.cell import WriteOnlyCell
        sheet.freeze_panes='C2'
        headers=['สถานี']+HEADERS+[
            'ราคา','เบรค','เงินจ่าย','ราคาโรงงาน','เงินโรงงาน','กำไร / ขาดทุน','สถานะ','การจ่ายเงิน','วันที่จ่าย',
            'ยอดคำนวณล่าสุด','ยอดจ่ายจริง','ส่วนต่าง','เวลาออกบิลจากบิลกระดาษ','เหตุผลที่รอตรวจ',
            'เจ้าของรถ','ครอบครัว / กลุ่ม','พื้นที่','คนขับ','หมายเหตุราคา',
        ]
        for i in range(1,len(headers)+1):sheet.column_dimensions[get_column_letter(i)].width=24 if i==1 else 19
        header_cells=[]
        for text in headers:
            cell=WriteOnlyCell(sheet,value=text);cell.font=Font(bold=True,color='416B33');cell.fill=PatternFill('solid',fgColor='D5EFC2');header_cells.append(cell)
        sheet.append(header_cells)
        for r in rows:
            payment_status = 'รอยืนยันยอดเดิม' if r['payment_review'] else ('จ่ายแล้ว' if r['paid'] else 'ยังไม่จ่าย')
            owner = r.get('owner') or {}
            values=[r['station']]+r['data']+[
                r['price'],r['brake'],r['amount'],r['factory_price'],r['factory_money'],r['profit'],
                r['status'],payment_status,r['paid_date'],r['current_amount'],r['paid_amount'],
                r['difference'],r['issued_at'],r['hold_reason'],
                owner.get('name') or '',owner.get('family') or '',owner.get('location') or '',
                owner.get('driver_name') or '',r.get('manual_note') or ('ราคาเฉพาะบิล' if r.get('manual_price') is not None else ''),
            ]
            cells=[]
            for value in values:
                cell=WriteOnlyCell(sheet,value=value)
                if isinstance(value,str):cell.data_type='s'
                elif isinstance(value,(float,int)):cell.number_format='#,##0.00'
                cells.append(cell)
            sheet.append(cells)
        sheet.auto_filter.ref=f'A1:{get_column_letter(len(headers))}{len(rows)+1}'
        summary=book.create_sheet('สรุป')
        summary.column_dimensions['A'].width=28
        summary.column_dimensions['B'].width=60
        for key, value in [
            ('รายการ','ค่า'),('ตัวกรอง',json.dumps(dict(request.args),ensure_ascii=False)),
            ('จำนวนบิล',len(rows)),('น้ำหนัก',sum(r['weight'] for r in rows)),
            ('เงินจ่าย',round(sum(r['amount'] or 0 for r in rows),2)),
            ('กำไร / ขาดทุน',round(sum(r['profit'] or 0 for r in rows),2)),
            ('บิลรอตั้งราคา',sum(r['status']=='รอตรวจราคา' or (not r['workflow'] and r['price']<=0) for r in rows)),
            ('ยอดที่จ่ายจริง',round(sum(r['paid_amount'] or 0 for r in rows),2)),
            ('ยอดค้างจ่าย',round(sum(r['amount'] or 0 for r in rows if not r['paid'] and r['price']>0 and r['status']=='OK'),2)),
            ('ยอดคำนวณล่าสุดของบิลจ่ายแล้ว',round(sum(r['current_amount'] or 0 for r in rows if r['paid']),2)),
            ('ส่วนต่างหลังจ่าย',round(sum(r['difference'] or 0 for r in rows),2)),
            ('บิลรอยืนยันยอดเดิม',sum(r['payment_review'] for r in rows)),
        ]:
            summary.append([key,value])
        buffer=io.BytesIO();book.save(buffer);buffer.seek(0)
        return send_file(buffer,as_attachment=True,download_name='cane-report.xlsx',mimetype='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')

    @app.get('/api/health')
    def health():
        return jsonify(
            ok=True,
            app='BillOiy',
            mode='web' if app.config.get('WEB_HOST_MODE') else ('viewer' if viewer_only else 'local'),
            configured=sharing.admin_configured() if app.config.get('WEB_HOST_MODE') else True,
        )

    @app.get('/login')
    def login_page():return app.send_static_file('login.html')

    @app.post('/api/login')
    def login():
        if request.headers.get('Origin') and request.headers['Origin']!=request.host_url.rstrip('/'):
            return jsonify(error='คำขอเข้าสู่ระบบไม่ถูกต้อง'),403
        role=sharing.login(str((request.get_json(silent=True) or {}).get('password','')))
        return jsonify(ok=True,role=role)

    @app.post('/api/logout')
    def logout():
        if request.headers.get('Origin') and request.headers['Origin']!=request.host_url.rstrip('/'):
            return jsonify(error='คำขอไม่ถูกต้อง'),403
        session.clear()
        return jsonify(ok=True)

    @app.get('/api/sharing')
    def sharing_info():
        info=sharing.info();manager=app.config.get('INTERNET')
        info['internet']=manager.status() if manager else dict(state='unavailable',url=None,error='')
        return jsonify(info)

    @app.post('/api/sharing')
    def sharing_config():
        data=request.get_json();sharing.configure(bool(data.get('enabled')),data.get('password'))
        if not data.get('enabled') and app.config.get('INTERNET'):app.config['INTERNET'].stop()
        return jsonify(sharing.info())

    @app.post('/api/internet/start')
    def internet_start():
        if sharing.settings().get('share_enabled')!='1':raise ValueError('กรุณาเปิดการเชื่อมต่อและตั้งรหัสก่อน')
        manager=app.config.get('INTERNET')
        if not manager:raise ValueError('กรุณาเปิดโปรแกรมผ่าน run.py หรือแอปที่แพ็กแล้ว')
        return jsonify(manager.start())

    @app.post('/api/internet/stop')
    def internet_stop():
        manager=app.config.get('INTERNET')
        if not manager:raise ValueError('ไม่พบการเชื่อมต่อ')
        return jsonify(manager.stop())

    @app.get('/api/state')
    def state():
        return jsonify(store.state(request.args.get('station',''),request.args.get('search',''),request.args.get('page',1),request.args.get('order','newest'),request.args.get('quick','')))

    @app.get('/api/token')
    def get_token():
        active_token = session.get('csrf_token') if app.config.get('WEB_HOST_MODE') else token
        return jsonify(token=None if g.view_only else active_token,view_only=g.view_only,web_mode=bool(app.config.get('WEB_HOST_MODE')))

    @app.get('/api/dashboard')
    def dashboard():
        return jsonify(store.dashboard(**{key:request.args.get(key,'') for key in ('station','start','end','status','grade')}))

    @app.get('/api/office-bills')
    def office_bills():
        return jsonify(store.office_bills(**{key:request.args.get(key,'') for key in ('station','start','end','search','state','grade','issue','page')}))

    @app.route('/api/bill-state', methods=['GET','POST'])
    def bill_state():
        if request.method == 'GET':
            return jsonify(history=store.bill_state_history(request.args.get('bill','')))
        data = request.get_json()
        store.set_bill_state(data.get('bill',''),data.get('state'),data.get('reason',''))
        return jsonify(ok=True)

    @app.get('/api/missing-bills')
    def missing_bills():
        return jsonify(store.missing_bills(request.args.get('hand',''),request.args.get('station','')))

    @app.get('/api/bill')
    def bill_preview():
        return jsonify(store.bill_preview(request.args.get('bill','')))

    @app.get('/api/dashboard/issues')
    def dashboard_issues():
        filters = {key:request.args.get(key,'') for key in ('station','start','end','status','grade')}
        return jsonify(items=store.dashboard_issues(request.args.get('issue',''), **filters))

    @app.post('/api/scan')
    def scan():
        start = time.perf_counter()
        data = request.get_json()
        try:
            result = store.scan(data.get('bill',''),brake=data.get('brake',0),managed=True)
        except ValueError as error:
            ops.fail(data.get('bill',''),str(error),data.get('brake',0))
            raise
        result['ms'] = round((time.perf_counter()-start)*1000,2)
        return jsonify(result)

    @app.post('/api/import')
    def import_file():
        data = request.get_json(silent=True)
        if not isinstance(data,dict) or not isinstance(data.get('token'),str):
            raise ValueError('กรุณาตรวจผลต่างของไฟล์ก่อนยืนยัน')
        return jsonify(office.commit(data['token']))

    @app.route('/api/import/preview',methods=['GET','POST'])
    def import_preview():
        if request.method == 'GET':
            return jsonify(office.details(request.args.get('token'),request.args.get('kind','added'),
                                          request.args.get('page',1,type=int)))
        upload = request.files.get('file')
        if not upload or not upload.filename.lower().endswith('.xlsx'):
            raise ValueError('กรุณาเลือกไฟล์ .xlsx')
        with tempfile.TemporaryDirectory() as folder:
            name = Path(upload.filename.replace('\\','/')).name
            path = Path(folder)/'office.xlsx'
            upload.save(path)
            return jsonify(office.preview(path,name,request.form.get('sent_at')))

    @app.post('/api/update')
    def update():
        data = request.get_json()
        ops.change(
            int(data['id']), data.get('price'), data.get('brake'),
            manual_price=data.get('manual_price'),
            manual_note=data.get('manual_note'),
            clear_manual_price=bool(data.get('clear_manual_price', False)),
        )
        return jsonify(ok=True)

    @app.post('/api/delete')
    def delete():
        ops.change(int(request.get_json()['id']),delete=True); return jsonify(ok=True)

    @app.post('/api/recheck')
    def recheck():
        ops.backup('before-recheck')
        result=store.recheck()
        with store.connect() as db:ops.audit(db,None,'recheck',None,dict(updated=result))
        return jsonify(updated=result)

    @app.get('/api/export')
    def export():
        station = request.args.get('station','')
        rows = ops.filtered(dict(station=station))
        buffer = io.StringIO(); writer = csv.writer(buffer)
        writer.writerow(['สถานี']+HEADERS+['ราคา','เบรค','เงินจ่าย','สถานะ','ยอดคำนวณล่าสุด','ยอดจ่ายจริง','ส่วนต่าง','เจ้าของรถ','ครอบครัว / กลุ่ม','พื้นที่','คนขับ','หมายเหตุราคา'])
        for r in rows:
            owner = r.get('owner') or {}
            cells = [r['station']]+r['data']+[r['price'],r['brake'],r['amount'],r['status'],
                                              r['current_amount'],r['paid_amount'],r['difference'],
                                              owner.get('name') or '',owner.get('family') or '',owner.get('location') or '',
                                              owner.get('driver_name') or '',r.get('manual_note') or '']
            writer.writerow(["'"+v if isinstance(v,str) and v.startswith(('=','+','-','@')) else v for v in cells])
        return send_file(io.BytesIO(buffer.getvalue().encode('utf-8-sig')),mimetype='text/csv',as_attachment=True,download_name='cane-entries.csv')
    return app
