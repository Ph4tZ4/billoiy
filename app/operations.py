"""Operational workflows shared by the desktop API."""
import json
import sqlite3
import hashlib
import math
from contextlib import closing
from datetime import datetime, date
from pathlib import Path
from .core import SEARCH_SQL, STATION_SQL, numeric, amount, profitability, round_money, search_args
from .purchase import TARGET_TYPES, grade_code, local_timestamp, normalize_bill, normalize_text, plate_key

class Operations:
    def __init__(self, store):
        self.store=store
        with store.connect() as db:
            db.execute("INSERT OR IGNORE INTO factory_rates(season,start,base,factor) VALUES('ค่าเริ่มต้น','0001-01-01',890,53.4)")
        folder=Path(store.path).parent/'backups';folder.mkdir(exist_ok=True)
        self.folder=folder
        if not list(folder.glob(date.today().isoformat()+'-*.sqlite3')):self.backup('daily')
    def backup(self,label='manual'):
        name=datetime.now().strftime('%Y-%m-%d-%H%M%S-%f')+'-'+label+'.sqlite3'
        with self.store.connect() as src,closing(sqlite3.connect(self.folder/name)) as dest:
            src.backup(dest)
        return name
    def backups(self):
        return [dict(name=p.name,size=p.stat().st_size) for p in sorted(self.folder.glob('*.sqlite3'),reverse=True)]
    def restore(self,name):
        if Path(name).name!=name:raise ValueError('ชื่อไฟล์สำรองไม่ถูกต้อง')
        path=self.folder/name
        if not path.is_file():raise ValueError('ไม่พบไฟล์สำรอง')
        with closing(sqlite3.connect(path)) as src:
            if src.execute('PRAGMA integrity_check').fetchone()[0]!='ok':raise ValueError('ไฟล์สำรองเสียหาย')
            if not src.execute("SELECT name FROM sqlite_master WHERE name='entries'").fetchone():raise ValueError('ไฟล์สำรองไม่ถูกต้อง')
            self.backup('before-restore')
            with self.store.connect() as dest:src.backup(dest)
        self.store.__init__(self.store.path, backup_existing=False)
        self.__init__(self.store)
    def rates(self):
        with self.store.connect() as db:return [dict(r) for r in db.execute('SELECT * FROM factory_rates ORDER BY start DESC')]
    def save_rate(self,season,start,base,factor):
        date.fromisoformat(start);base=float(numeric(base));factor=float(numeric(factor))
        if base<0 or factor<0 or not str(season).strip():raise ValueError('กรุณาตรวจชื่อฤดูและราคา')
        self.backup('before-rates')
        with self.store.connect() as db:
            db.execute('INSERT INTO factory_rates(season,start,base,factor) VALUES(?,?,?,?) ON CONFLICT(start) DO UPDATE SET season=excluded.season,base=excluded.base,factor=excluded.factor',(season,start,base,factor))
            self.audit(db,None,'factory_rate',None,dict(season=season,start=start,base=base,factor=factor))
    def rate(self,day):
        rates=self.rates()
        return next((r for r in rates if r['start']<=(day or '0001-01-01')),dict(base=890,factor=53.4))
    def detail(self,id):
        with self.store.connect() as db:
            r=db.execute('SELECT * FROM entries WHERE id=?',(id,)).fetchone()
            if not r:raise ValueError('ไม่พบรายการ')
            history=[dict(h) for h in db.execute('SELECT * FROM history WHERE entry_id=? ORDER BY id DESC',(id,))]
            owners = self.store.owner_map(db)
            entry = self.store.entry_view(r, self.store.factory_rate(db, r['bill_date']), owners)
            if r['purchase_rate_id']:
                rule = db.execute('SELECT * FROM purchase_rates WHERE id=?', (r['purchase_rate_id'],)).fetchone()
                if rule:
                    info = dict(rule)
                    info['target_label'] = self._rate_target_label(db, info['target_type'], info['target_value'])
                    entry['purchase_rate'] = info
                else:
                    entry['purchase_rate'] = None
            return dict(entry=entry,history=history)

    @staticmethod
    def _rate_target_label(db, target_type, target_value):
        if target_type == 'customer' and target_value:
            row = db.execute('SELECT name FROM customers WHERE id=?', (int(target_value),)).fetchone()
            return row['name'] if row else f'เจ้าของรถ #{target_value}'
        return target_value or ''

    def audit(self,db,id,action,before,after):
        self.store.audit(db,id,action,before,after)

    def customers(self):
        with self.store.connect() as db:
            people = [dict(r, vehicles=[]) for r in db.execute(
                'SELECT * FROM customers ORDER BY CASE WHEN family="" THEN 1 ELSE 0 END, family, name'
            )]
            by_id = {p['id']: p for p in people}
            registered = set()
            for v in db.execute('SELECT * FROM vehicles ORDER BY plate'):
                registered.add(v['plate_key'])
                if v['customer_id'] in by_id:
                    by_id[v['customer_id']]['vehicles'].append(dict(v))
            families = sorted({p['family'] for p in people if p['family']})
            locations = sorted({p['location'] for p in people if p['location']})
            seen, unassigned = set(), []
            for row in db.execute("""
                SELECT DISTINCT TRIM(json_extract(data,'$[6]')) AS plate FROM entries
                UNION SELECT DISTINCT TRIM(json_extract(data,'$[6]')) AS plate FROM bills
                ORDER BY 1
            """):
                plate = normalize_text(row['plate'])
                key = plate_key(plate)
                if not key or plate == 'ไม่มีทะเบียน' or key in registered or key in seen:
                    continue
                seen.add(key)
                unassigned.append(plate)
                if len(unassigned) >= 300:
                    break
            return dict(customers=people, families=families, locations=locations, unassigned_plates=unassigned)

    def save_customer(self, customer_id=None, name='', family='', aliases='', location='', phone='', note=''):
        name = normalize_text(name)
        family = normalize_text(family)
        aliases = normalize_text(aliases)
        location = normalize_text(location)
        phone = normalize_text(phone)
        note = normalize_text(note)
        if not name or len(name) > 120:
            raise ValueError('กรุณาระบุชื่อเจ้าของรถ')
        if any(len(v) > 200 for v in (family, aliases, location, phone, note)):
            raise ValueError('ข้อความยาวเกินกำหนด')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            dup = db.execute('SELECT id FROM customers WHERE LOWER(name)=LOWER(?)', (name,)).fetchone()
            if dup and (customer_id is None or dup['id'] != int(customer_id)):
                raise ValueError('มีรายชื่อเจ้าของรถนี้อยู่แล้ว')
            updated = 0
            if customer_id is not None:
                old = db.execute('SELECT * FROM customers WHERE id=?', (int(customer_id),)).fetchone()
                if not old:
                    raise ValueError('ไม่พบข้อมูลเจ้าของรถ')
                before = dict(old)
                db.execute(
                    'UPDATE customers SET name=?,family=?,aliases=?,location=?,phone=?,note=? WHERE id=?',
                    (name, family, aliases, location, phone, note, int(customer_id)),
                )
                saved = dict(db.execute('SELECT * FROM customers WHERE id=?', (int(customer_id),)).fetchone())
                self.audit(db, None, 'customer', before, saved)
                if before['family'] != family or before['location'] != location:
                    updated = self.store.reconcile(db, 'reprice', include_legacy=True)
            else:
                cur = db.execute(
                    'INSERT INTO customers(name,family,aliases,location,phone,note) VALUES(?,?,?,?,?,?)',
                    (name, family, aliases, location, phone, note),
                )
                saved = dict(db.execute('SELECT * FROM customers WHERE id=?', (cur.lastrowid,)).fetchone())
                self.audit(db, None, 'customer', None, saved)
            return dict(customer=saved, updated=updated)

    def delete_customer(self, customer_id):
        customer_id = int(customer_id)
        self.backup('before-customer-delete')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT * FROM customers WHERE id=?', (customer_id,)).fetchone()
            if not old:
                raise ValueError('ไม่พบข้อมูลเจ้าของรถ')
            vehicles = [dict(r) for r in db.execute('SELECT * FROM vehicles WHERE customer_id=?', (customer_id,))]
            db.execute('DELETE FROM vehicles WHERE customer_id=?', (customer_id,))
            db.execute("DELETE FROM purchase_rates WHERE target_type='customer' AND target_value=?", (str(customer_id),))
            db.execute('DELETE FROM customers WHERE id=?', (customer_id,))
            self.audit(db, None, 'customer_delete', {**dict(old), 'vehicles': vehicles}, None)
            return dict(updated=self.store.reconcile(db, 'reprice', include_legacy=True))

    def save_vehicle(self, plate, customer_id, driver_name='', note='', allow_reassign=False):
        plate = normalize_text(plate)
        key = plate_key(plate)
        driver_name = normalize_text(driver_name)
        note = normalize_text(note)
        if not key or len(plate) > 80 or plate == 'ไม่มีทะเบียน':
            raise ValueError('กรุณาระบุทะเบียนรถให้ถูกต้อง')
        customer_id = int(customer_id)
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            owner = db.execute('SELECT * FROM customers WHERE id=?', (customer_id,)).fetchone()
            if not owner:
                raise ValueError('ไม่พบรายชื่อเจ้าของรถที่เลือก')
            existing = db.execute(
                'SELECT v.*, c.name AS owner_name FROM vehicles v JOIN customers c ON c.id=v.customer_id WHERE v.plate_key=?',
                (key,),
            ).fetchone()
            if existing and existing['customer_id'] != customer_id and not allow_reassign:
                raise ValueError(f"ทะเบียน {existing['plate']} ผูกอยู่กับ {existing['owner_name']} แล้ว")
            before = dict(existing) if existing else None
            db.execute("""
                INSERT INTO vehicles(plate_key,plate,customer_id,driver_name,note) VALUES(?,?,?,?,?)
                ON CONFLICT(plate_key) DO UPDATE SET plate=excluded.plate,customer_id=excluded.customer_id,
                    driver_name=excluded.driver_name,note=excluded.note
            """, (key, plate, customer_id, driver_name, note))
            saved = dict(db.execute('SELECT * FROM vehicles WHERE plate_key=?', (key,)).fetchone())
            self.audit(db, None, 'vehicle', before, {**saved, 'owner_name': owner['name']})
            updated = self.store.reconcile(db, 'reprice', include_legacy=True)
            return dict(vehicle=saved, updated=updated)

    def delete_vehicle(self, plate):
        key = plate_key(plate)
        if not key:
            raise ValueError('กรุณาระบุทะเบียนรถ')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT * FROM vehicles WHERE plate_key=?', (key,)).fetchone()
            if not old:
                raise ValueError('ไม่พบทะเบียนรถนี้')
            db.execute('DELETE FROM vehicles WHERE plate_key=?', (key,))
            self.audit(db, None, 'vehicle_delete', dict(old), None)
            return dict(updated=self.store.reconcile(db, 'reprice', include_legacy=True))

    def purchase_rates(self):
        with self.store.connect() as db:
            customers = [dict(r) for r in db.execute('SELECT id,name,family,location FROM customers ORDER BY name')]
            names = {str(c['id']): c['name'] for c in customers}
            rates = []
            for r in db.execute('SELECT * FROM purchase_rates ORDER BY starts_at DESC,id DESC'):
                item = dict(r)
                item['target_label'] = names.get(item['target_value'], item['target_value']) if item['target_type'] == 'customer' else item['target_value']
                rates.append(item)
            stations = [dict(r) for r in db.execute('SELECT code,name FROM stations ORDER BY name,code')]
            families = sorted({c['family'] for c in customers if c['family']})
            locations = sorted({c['location'] for c in customers if c['location']})
            return dict(rates=rates,stations=stations,customers=customers,families=families,locations=locations)

    def save_purchase_rate(self, station, grade, starts_at, price, target_type='', target_value=''):
        station = str(station or '').strip().upper()
        grade = grade_code(grade)
        starts_at = local_timestamp(starts_at)
        price = numeric(price)
        target_type = str(target_type or '').strip()
        if target_type not in TARGET_TYPES:
            raise ValueError('ประเภทกลุ่มเป้าหมายราคาไม่ถูกต้อง')
        if price <= 0 or not math.isfinite(float(price)) or len(grade) > 30 or len(station) > 3:
            raise ValueError('กรุณาตรวจราคา เกรด และรหัสสถานี')
        if target_type == '':
            target_value = ''
        elif target_type == 'customer':
            try:
                target_value = str(int(target_value))
            except (TypeError, ValueError):
                raise ValueError('กรุณาเลือกเจ้าของรถ') from None
        else:
            target_value = normalize_text(target_value)
            if not target_value or len(target_value) > 120:
                raise ValueError('กรุณาระบุชื่อครอบครัวหรือพื้นที่ให้ครบถ้วน')
        values = (target_type,target_value,station,grade,starts_at,float(price))
        self.backup('before-purchase-rate')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if target_type == 'customer' and not db.execute('SELECT 1 FROM customers WHERE id=?', (int(target_value),)).fetchone():
                raise ValueError('ไม่พบรายชื่อเจ้าของรถที่เลือก')
            old = db.execute(
                'SELECT * FROM purchase_rates WHERE target_type=? AND target_value=? AND station_code=? AND grade=? AND starts_at=?',
                values[:5],
            ).fetchone()
            if old and old['price'] == values[5]:
                return dict(updated=0)
            db.execute("""
                INSERT INTO purchase_rates(target_type,target_value,station_code,grade,starts_at,price) VALUES(?,?,?,?,?,?)
                ON CONFLICT(target_type,target_value,station_code,grade,starts_at) DO UPDATE SET price=excluded.price
            """, values)
            self.audit(db,None,'purchase_rate',dict(old) if old else None,
                       dict(target_type=target_type,target_value=target_value,station_code=station,grade=grade,starts_at=starts_at,price=values[5]))
            return dict(updated=self.store.reconcile(db,'reprice',include_legacy=True))

    def delete_purchase_rate(self, rate_id):
        rate_id = int(rate_id)
        self.backup('before-purchase-rate-delete')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            old = db.execute('SELECT * FROM purchase_rates WHERE id=?', (rate_id,)).fetchone()
            if not old:
                raise ValueError('ไม่พบรายการราคานี้')
            db.execute('DELETE FROM purchase_rates WHERE id=?', (rate_id,))
            self.audit(db, None, 'purchase_rate_delete', dict(old), None)
            return dict(updated=self.store.reconcile(db, 'reprice', include_legacy=True))

    def change(self,id,price=None,brake=None,paid=None,paid_date=None,delete=False,expected_amount=None,verified_amount=None,manual_price=None,manual_note=None,clear_manual_price=False):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row=db.execute('SELECT * FROM entries WHERE id=?',(id,)).fetchone()
            if not row:raise ValueError('ไม่พบรายการ')
            before=dict(row)
            if delete:
                if row['paid']:
                    raise ValueError('บิลจ่ายแล้วต้องเก็บไว้ในประวัติ')
                self.audit(db,id,'delete',before,None)
                db.execute('DELETE FROM entries WHERE id=?',(id,))
                remaining = db.execute('SELECT id FROM entries WHERE UPPER(TRIM(bill))=?',
                                       (normalize_bill(row['bill']),)).fetchall()
                if len(remaining) == 1:
                    self.store.reconcile(db,'recheck',entry_id=remaining[0]['id'])
                return
            action = 'update'
            if paid is not None:
                action = 'payment'
                total = snapshot = None
                if paid:
                    if row['paid'] and row['paid_amount'] is not None:
                        return
                    if not paid_date:
                        raise ValueError('กรุณาเลือกวันที่จ่าย')
                    paid_date = date.fromisoformat(paid_date).isoformat()
                    entry = {**before, 'data':json.loads(row['data'])}
                    if row['paid']:
                        if verified_amount in (None, '') or numeric(verified_amount) < 0:
                            raise ValueError('กรุณาระบุยอดจ่ายจริงจากหลักฐานเดิม')
                        total = round_money(verified_amount)
                        snapshot = json.dumps(dict(date=paid_date,amount=total,source='verified'), ensure_ascii=False)
                    else:
                        total = self.store.current_amount(entry)
                        if total is None or row['price']<=0 or row['status']!='OK':
                            raise ValueError('ต้องตรวจข้อมูลและตั้งราคาก่อนระบุว่าจ่ายแล้ว')
                        if row['workflow'] and (expected_amount in (None, '') or numeric(expected_amount) != numeric(total)):
                            raise ValueError('ยอดจ่ายเปลี่ยนแล้ว กรุณาเปิดรายละเอียดและตรวจยอดใหม่')
                        snapshot = self.store.payment_snapshot(entry,paid_date,total,'recorded')
                db.execute('UPDATE entries SET paid=?,paid_date=?,paid_amount=?,payment_snapshot=? WHERE id=?',
                           (int(bool(paid)),paid_date if paid else None,total,snapshot,id))
            else:
                brake=float(numeric(brake))
                if row['workflow'] and (clear_manual_price or manual_price not in (None, '')):
                    if row['paid']:
                        raise ValueError('บิลจ่ายแล้วไม่สามารถแก้ราคาเฉพาะบิลได้')
                    if clear_manual_price:
                        mp, note = None, None
                        reconcile_action = 'reprice'
                    else:
                        mp = float(numeric(manual_price))
                        if mp <= 0 or not math.isfinite(mp):
                            raise ValueError('ราคาเฉพาะบิลต้องมากกว่า 0')
                        note = normalize_text(manual_note)
                        reconcile_action = 'manual_price'
                    db.execute('UPDATE entries SET brake=?,manual_price=?,manual_note=? WHERE id=?',(brake,mp,note,id))
                    reconciled = self.store.reconcile(db,reconcile_action,entry_id=id)
                    after=dict(db.execute('SELECT * FROM entries WHERE id=?',(id,)).fetchone())
                    if not reconciled and before != after:
                        self.audit(db,id,reconcile_action,before,after)
                    return
                price=row['price'] if row['workflow'] else float(numeric(price))
                if price<0:raise ValueError('ราคาต้องไม่ติดลบ')
                db.execute('UPDATE entries SET price=?,brake=? WHERE id=?',(price,brake,id))
            after=dict(db.execute('SELECT * FROM entries WHERE id=?',(id,)).fetchone())
            self.audit(db,id,action,before,after)
    def history(self):
        with self.store.connect() as db:return [dict(r) for r in db.execute('SELECT * FROM history ORDER BY id DESC LIMIT 500')]
    def undo_delete(self,id):
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            h=db.execute("SELECT * FROM history WHERE id=? AND action='delete'",(id,)).fetchone()
            if not h:raise ValueError('ไม่พบรายการที่ลบ')
            r=json.loads(h['before_data']);keys=list(r)
            if db.execute('SELECT 1 FROM entries WHERE UPPER(TRIM(bill))=?', (normalize_bill(r['bill']),)).fetchone():
                raise ValueError('บิลนี้มีอยู่แล้ว คืนรายการซ้ำไม่ได้')
            try:db.execute('INSERT INTO entries('+','.join(keys)+') VALUES('+','.join('?' for _ in keys)+')',list(r.values()))
            except sqlite3.IntegrityError:raise ValueError('บิลนี้มีอยู่แล้ว คืนรายการซ้ำไม่ได้')
            self.audit(db,r['id'],'restore_entry',None,r)
            self.store.reconcile(db,'recheck',entry_id=r['id'])
    def failed(self):
        with self.store.connect() as db:return [dict(r) for r in db.execute('SELECT * FROM failed_scans WHERE resolved=0 ORDER BY id DESC LIMIT 500')]
    def fail(self,bill,reason,brake):
        try:
            brake = float(numeric(brake))
        except ValueError:
            brake = 0
        with self.store.connect() as db:
            db.execute('INSERT INTO failed_scans(bill,reason,price,brake) VALUES(?,?,0,?)',(str(bill or '').strip(),reason,brake))
    def filtered(self,filters):
        self.store.dashboard(**{k:filters.get(k,'') for k in ('station','start','end','status','grade')})
        clauses=[];args=[]
        for key,sql in [('station',STATION_SQL),('start','bill_date>=?'),('end','bill_date<=?'),('status','status=?'),('grade',"CAST(json_extract(data,'$[3]') AS TEXT)=?")]:
            if filters.get(key):clauses.append(sql);args.append(filters[key])
        if filters.get('search'):
            clauses.append(SEARCH_SQL);args.extend(search_args(filters['search']))
        with self.store.connect() as db:
            owners = self.store.owner_map(db)
            rows=db.execute('SELECT * FROM entries'+(' WHERE '+' AND '.join(clauses) if clauses else '')+' ORDER BY station,run',args).fetchall()
        rates=self.rates()
        result=[]
        for row in rows:
            rate=next((x for x in rates if x['start']<=(row['bill_date'] or '0001-01-01')),dict(base=890,factor=53.4))
            result.append(self.store.entry_view(row,rate,owners))
        return result
    def bulk(self,filters,price,brake,commit=False,signature=None):
        rows=[row for row in self.filtered(filters) if not row['workflow'] and not row['paid']]
        rates=self.rates();price=float(numeric(price));brake=float(numeric(brake))
        if price<0:raise ValueError('ราคาต้องไม่ติดลบ')
        fingerprint=hashlib.sha256(json.dumps(dict(rows=[(r['id'],r['price'],r['brake'],r['data'],r['paid']) for r in rows],rates=rates,price=price,brake=brake),sort_keys=True).encode()).hexdigest()
        if commit:
            if signature!=fingerprint:raise ValueError('ข้อมูลเปลี่ยนแล้ว กรุณาดูตัวอย่างใหม่')
            self.backup('before-bulk')
            with self.store.connect() as db:
                db.execute('BEGIN IMMEDIATE')
                for r in rows:
                    saved = db.execute('SELECT * FROM entries WHERE id=? AND workflow=0 AND paid=0',(r['id'],)).fetchone()
                    if not saved or (saved['price'],saved['brake'],json.loads(saved['data'])) != (r['price'],r['brake'],r['data']):
                        raise ValueError('ข้อมูลเปลี่ยนแล้ว กรุณาดูตัวอย่างใหม่')
                    db.execute('UPDATE entries SET price=?,brake=? WHERE id=?',(price,brake,r['id']))
                    self.audit(db,r['id'],'bulk_update',dict(saved),{**dict(saved),'price':price,'brake':brake})
        return dict(count=len(rows),before=sum(r['amount'] or 0 for r in rows),after=sum(amount(r['data'],price,brake) for r in rows),profit_before=sum(r['profit'] or 0 for r in rows),profit_after=sum((profitability(r['data'],price,brake,r['status'],next((x['base'] for x in rates if x['start']<=(r['bill_date'] or '0001-01-01')),890),next((x['factor'] for x in rates if x['start']<=(r['bill_date'] or '0001-01-01')),53.4))['profit'] or 0) for r in rows),signature=fingerprint)
