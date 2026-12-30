import json
import re
import sqlite3
import uuid
from contextlib import closing
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from datetime import date, datetime
from functools import lru_cache
import openpyxl
from .purchase import PurchaseRates, normalize_bill, normalize_text, paper_time, plate_key

MAP = [0, 2, 5, 6, 9, 10, 11, 12, 13]
HEADERS = ['Quota No.', 'เลขที่บิลรับอ้อย', 'วันที่', 'เกรดอ้อย', 'น้ำหนักอ้อยสุทธิ', 'CCS', 'ทะเบียนรถบรรทุก', 'ราคาน้ำมันรวม', 'จำนวนน้ำมัน(ลิตร)']
# One bound value holding one or more station names or leading station codes, separated by newlines.
STATION_SQL = "EXISTS(SELECT 1 FROM (SELECT char(10)||?||char(10) picked) WHERE instr(picked,char(10)||station||char(10))>0 OR (station GLOB '[0-9]*' AND instr(picked,char(10)||substr(station,1,instr(station||' ',' ')-1)||char(10))>0))"
SEARCH_SQL = """(instr(LOWER(bill),LOWER(?))>0 OR instr(LOWER(COALESCE(json_extract(data,'$[6]'),'')),LOWER(?))>0 OR EXISTS(
    SELECT 1 FROM vehicles v JOIN customers c ON c.id=v.customer_id
    WHERE v.plate_key=plate_key(json_extract(entries.data,'$[6]'))
      AND (instr(LOWER(c.name),LOWER(?))>0 OR instr(LOWER(c.family),LOWER(?))>0 OR instr(LOWER(c.aliases),LOWER(?))>0
           OR instr(LOWER(c.location),LOWER(?))>0 OR instr(LOWER(v.driver_name),LOWER(?))>0 OR instr(LOWER(v.plate),LOWER(?))>0)
))"""

def search_args(query):
    return [query] * 8

def numeric(value):
    try:
        n = Decimal(str(value or 0))
        if not n.is_finite():
            raise ValueError('กรุณาใส่ตัวเลขที่ถูกต้อง')
        return n
    except InvalidOperation:
        raise ValueError('กรุณาใส่ตัวเลขที่ถูกต้อง')

def amount(data, price, brake):
    return round_money(numeric(data[4]) * numeric(price) - numeric(data[7]) + numeric(brake))

def round_money(value):
    return float(numeric(value).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))

def profitability(data, price, brake, status='OK', base=890, factor=53.4):
    if status != 'OK' or numeric(price)<=0:
        return dict(factory_price=None, factory_money=None, profit=None)
    rate = (numeric(data[5])-10)*numeric(factor)+numeric(base)
    revenue = (rate*numeric(data[4])).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP)
    profit = revenue-Decimal(str(amount(data,price,brake)))
    return dict(factory_price=float(rate), factory_money=float(revenue), profit=float(profit))

def factory_revenue(ccs, weight, base, factor):
    return float((((numeric(ccs)-10)*numeric(factor)+numeric(base))*numeric(weight)).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))

def payout(weight, price, oil, brake):
    return round_money(numeric(weight)*numeric(price)-numeric(oil)+numeric(brake))

def run_number(bill):
    s = re.sub(r'\D', '', bill.split('/', 1)[-1])
    return int(s or 0)

@lru_cache(maxsize=4096)
def bill_date(value):
    """Normalize Excel ISO dates and Thai Buddhist dates, never guess invalid dates."""
    if not value:
        return None
    value = str(value).strip()
    try:
        parsed = date.fromisoformat(value[:10])
        return (parsed.replace(year=parsed.year-543) if parsed.year >= 2400 else parsed).isoformat()
    except ValueError:
        pass
    months = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.']
    match = re.fullmatch(r'(\d{1,2})\s+([^\s]+)\s+(\d{2,4})', value)
    if match and match[2] in months:
        year = int(match[3])
        year = year + 2500 if year < 100 else year
        year = year - 543 if year >= 2400 else year
        try:
            return date(year, months.index(match[2])+1, int(match[1])).isoformat()
        except ValueError:
            return None
    for pattern in ('%d/%m/%Y', '%d-%m-%Y'):
        try:
            parsed = datetime.strptime(value, pattern).date()
            if parsed.year >= 2400:
                parsed = parsed.replace(year=parsed.year-543)
            return parsed.isoformat()
        except ValueError:
            pass
    return None


class ClosingConnection(sqlite3.Connection):
    def __exit__(self, *exc):
        try:
            return super().__exit__(*exc)
        finally:
            self.close()


class Store:
    def __init__(self, path, backup_existing=True):
        self.path = str(path)
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            columns = {row['name'] for row in db.execute('PRAGMA table_info(entries)')}
            rate_cols = {row['name'] for row in db.execute('PRAGMA table_info(purchase_rates)')}
            needs_backup = (columns and 'workflow' not in columns) or (rate_cols and 'target_type' not in rate_cols)
            if backup_existing and needs_backup:
                folder = Path(path).parent/'backups'
                folder.mkdir(exist_ok=True)
                name = datetime.now().strftime('%Y-%m-%d-%H%M%S-%f') + '-before-upgrade.sqlite3'
                with closing(sqlite3.connect(folder/name)) as backup:
                    db.backup(backup)
            db.executescript('''
                CREATE TABLE IF NOT EXISTS bills(bill TEXT PRIMARY KEY, station TEXT NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS stations(code TEXT PRIMARY KEY, name TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY, station TEXT NOT NULL, bill TEXT NOT NULL, data TEXT NOT NULL, price REAL NOT NULL DEFAULT 0, brake REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'OK', run INTEGER NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP, UNIQUE(station,bill));
                CREATE INDEX IF NOT EXISTS entries_station ON entries(station,id);
                CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT);
                CREATE TABLE IF NOT EXISTS factory_rates(id INTEGER PRIMARY KEY,season TEXT NOT NULL,start TEXT NOT NULL UNIQUE,base REAL NOT NULL,factor REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS purchase_rates(id INTEGER PRIMARY KEY,target_type TEXT NOT NULL DEFAULT '',target_value TEXT NOT NULL DEFAULT '',station_code TEXT NOT NULL,grade TEXT NOT NULL,starts_at TEXT NOT NULL,price REAL NOT NULL,UNIQUE(target_type,target_value,station_code,grade,starts_at));
                CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE,family TEXT NOT NULL DEFAULT '',aliases TEXT NOT NULL DEFAULT '',location TEXT NOT NULL DEFAULT '',phone TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '',created TEXT DEFAULT CURRENT_TIMESTAMP);
                CREATE TABLE IF NOT EXISTS vehicles(plate_key TEXT PRIMARY KEY,plate TEXT NOT NULL,customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,driver_name TEXT NOT NULL DEFAULT '',note TEXT NOT NULL DEFAULT '',created TEXT DEFAULT CURRENT_TIMESTAMP);
                CREATE INDEX IF NOT EXISTS vehicles_customer ON vehicles(customer_id);
                CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY,entry_id INTEGER,action TEXT,before_data TEXT,after_data TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP);
                CREATE TABLE IF NOT EXISTS failed_scans(id INTEGER PRIMARY KEY,bill TEXT,reason TEXT,price REAL,brake REAL,resolved INTEGER DEFAULT 0,created TEXT DEFAULT CURRENT_TIMESTAMP);
                CREATE INDEX IF NOT EXISTS history_entry ON history(entry_id,id);
                CREATE TABLE IF NOT EXISTS office_imports(id INTEGER PRIMARY KEY,revision TEXT NOT NULL UNIQUE,sha256 TEXT NOT NULL UNIQUE,name TEXT NOT NULL,sent_at TEXT NOT NULL,summary TEXT NOT NULL,created TEXT DEFAULT CURRENT_TIMESTAMP);
                CREATE TABLE IF NOT EXISTS office_missing(bill TEXT PRIMARY KEY,station TEXT NOT NULL,data TEXT NOT NULL,revision TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS bill_states(bill TEXT PRIMARY KEY,state TEXT NOT NULL,reason TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS entries_bill_key ON entries(UPPER(TRIM(bill)));
                CREATE INDEX IF NOT EXISTS bills_bill_key ON bills(UPPER(TRIM(bill)));
            ''')
            db.execute('BEGIN IMMEDIATE')
            rate_cols = {row['name'] for row in db.execute('PRAGMA table_info(purchase_rates)')}
            if 'target_type' not in rate_cols:
                # Rebuild table so UNIQUE includes target_type and target_value while preserving existing IDs.
                db.executescript('''
                    CREATE TABLE purchase_rates_v2(
                        id INTEGER PRIMARY KEY,
                        target_type TEXT NOT NULL DEFAULT '',
                        target_value TEXT NOT NULL DEFAULT '',
                        station_code TEXT NOT NULL,
                        grade TEXT NOT NULL,
                        starts_at TEXT NOT NULL,
                        price REAL NOT NULL,
                        UNIQUE(target_type,target_value,station_code,grade,starts_at)
                    );
                    INSERT INTO purchase_rates_v2(id,target_type,target_value,station_code,grade,starts_at,price)
                    SELECT id,'','',station_code,grade,starts_at,price FROM purchase_rates;
                    DROP TABLE purchase_rates;
                    ALTER TABLE purchase_rates_v2 RENAME TO purchase_rates;
                ''')
            if 'edited_by' in {row['name'] for row in db.execute('PRAGMA table_info(bill_states)')}:
                db.execute('ALTER TABLE bill_states RENAME COLUMN edited_by TO reason')
            columns = {row['name'] for row in db.execute('PRAGMA table_info(entries)')}
            for name, definition in [
                ('paid', 'INTEGER NOT NULL DEFAULT 0'), ('paid_date', 'TEXT'),
                ('workflow', 'INTEGER NOT NULL DEFAULT 0'), ('issued_at', 'TEXT'),
                ('purchase_rate_id', 'INTEGER'), ('hold_reason', 'TEXT'),
                ('paid_amount', 'REAL'), ('payment_snapshot', 'TEXT'),
                ('manual_price', 'REAL'), ('manual_note', 'TEXT'), ('sheet_profit', 'REAL'),
            ]:
                if name not in columns:db.execute(f'ALTER TABLE entries ADD COLUMN {name} {definition}')
            if 'bill_date' not in columns:
                db.execute('ALTER TABLE entries ADD COLUMN bill_date TEXT')
                db.execute("UPDATE entries SET bill_date=normalize_bill_date(json_extract(data,'$[2]'))")
            db.execute('CREATE INDEX IF NOT EXISTS entries_bill_date ON entries(bill_date)')
            db.execute('''
                CREATE TRIGGER IF NOT EXISTS entries_date_insert AFTER INSERT ON entries BEGIN
                    UPDATE entries SET bill_date=normalize_bill_date(json_extract(NEW.data,'$[2]')) WHERE id=NEW.id;
                END
            ''')
            db.execute('''
                CREATE TRIGGER IF NOT EXISTS entries_date_update AFTER UPDATE OF data ON entries BEGIN
                    UPDATE entries SET bill_date=normalize_bill_date(json_extract(NEW.data,'$[2]')) WHERE id=NEW.id;
                END
            ''')
            if 'workflow' not in columns:
                self.migrate_payments(db)
                self.reconcile(db, 'upgrade', include_legacy=True)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=30, factory=ClosingConnection)
        db.row_factory = sqlite3.Row
        db.create_function('normalize_bill_date', 1, bill_date)
        db.create_function('factory_revenue',4,factory_revenue,deterministic=True)
        db.create_function('payout',4,payout,deterministic=True)
        db.create_function('plate_key',1,plate_key,deterministic=True)
        return db

    @staticmethod
    def owner_map(db):
        return {
            row['plate_key']: dict(row)
            for row in db.execute("""
                SELECT v.plate_key, v.plate, v.driver_name, v.note AS vehicle_note,
                       c.id, c.name, c.family, c.aliases, c.location, c.phone, c.note
                FROM vehicles v JOIN customers c ON c.id=v.customer_id
            """)
        }

    @staticmethod
    def audit(db, entry_id, action, before, after):
        db.execute('INSERT INTO history(entry_id,action,before_data,after_data) VALUES(?,?,?,?)',
                       (entry_id, action, json.dumps(before, ensure_ascii=False), json.dumps(after, ensure_ascii=False)))

    @staticmethod
    def payment_snapshot(row, day, total, source):
        data = row['data']
        if isinstance(data, str):
            data = json.loads(data)
        return json.dumps(dict(date=day, amount=total, price=row['price'],
                               weight=data[4], oil=data[7], brake=row['brake'],
                               purchase_rate_id=row.get('purchase_rate_id'), source=source), ensure_ascii=False)

    def migrate_payments(self, db):
        payments = db.execute("""
            SELECT e.id,e.bill,e.paid_date,(
                SELECT after_data FROM history WHERE entry_id=e.id AND action='payment' ORDER BY id DESC LIMIT 1
            ) AS evidence
            FROM entries e WHERE e.paid=1
        """).fetchall()
        for row in payments:
            if not row['evidence']:
                continue
            try:
                old = json.loads(row['evidence'])
                if not old or not old['paid'] or old['bill'] != row['bill'] or old['paid_date'] != row['paid_date']:
                    continue
                total = amount(json.loads(old['data']), old['price'], old['brake'])
                snapshot = self.payment_snapshot(old, row['paid_date'], total, 'history')
            except (ValueError, KeyError, TypeError, IndexError, InvalidOperation):
                continue
            db.execute('UPDATE entries SET paid_amount=?,payment_snapshot=? WHERE id=?', (total, snapshot, row['id']))

    @staticmethod
    def current_amount(entry):
        if entry['workflow'] and (entry['status'] != 'OK' or entry['price'] <= 0):
            return None
        try:
            return amount(entry['data'], entry['price'], entry['brake'])
        except (ValueError, InvalidOperation):
            return None

    def entry_view(self, row, factory_rate, owners=None):
        entry = dict(row)
        entry['data'] = json.loads(row['data']) if isinstance(row['data'], str) else row['data']
        plate = entry['data'][6] if len(entry['data']) > 6 else ''
        entry['owner'] = owners.get(plate_key(plate)) if owners and plate else None
        current = self.current_amount(entry)
        try:
            entry['weight'] = float(numeric(entry['data'][4]))
        except ValueError:
            entry['weight'] = 0
        paid = entry['paid_amount']
        entry['current_amount'] = current
        entry['amount'] = paid if entry['paid'] else current
        entry['payment_review'] = bool(entry['paid'] and paid is None)
        entry['difference'] = round_money(numeric(current)-numeric(paid)) if entry['paid'] and current is not None and paid is not None else None
        entry['payment_snapshot'] = json.loads(entry['payment_snapshot']) if entry['payment_snapshot'] else None
        figures = dict(factory_price=None, factory_money=None, profit=None)
        if current is not None and entry['amount'] is not None:
            try:
                figures = profitability(entry['data'], entry['price'], entry['brake'], entry['status'],
                                        factory_rate['base'], factory_rate['factor'])
                if entry['paid'] and figures['factory_money'] is not None:
                    figures['profit'] = round(figures['factory_money']-paid, 2)
            except (ValueError, InvalidOperation):
                pass
        if entry.get('sheet_profit') is not None:  # Google Sheet column R is the source of truth
            figures['profit'] = entry['sheet_profit']
        return {**entry, **figures}

    @staticmethod
    def assess(rates, bill, data, issued_at, manual_price=None):
        day = bill_date(data[2])
        if not day:
            return None, 'รอตรวจข้อมูล', 'วันที่ในไฟล์สำนักงานอ่านไม่ได้'
        try:
            weight, ccs, oil, liters = (numeric(data[index]) for index in (4, 5, 7, 8))
            if weight <= 0 or ccs < 0 or oil < 0 or liters < 0:
                raise ValueError
        except ValueError:
            return None, 'รอตรวจข้อมูล', 'ตรวจน้ำหนักสุทธิ CCS และข้อมูลน้ำมันใน Excel'
        if liters > 0 and data[7] in (None, ''):
            return None, 'รอตรวจค่าน้ำมัน', 'มีจำนวนลิตรและช่องยอดค่าน้ำมันว่าง'
        if manual_price is not None:
            try:
                if numeric(manual_price) <= 0:
                    raise ValueError
            except ValueError:
                return None, 'รอตรวจราคา', 'ราคาเฉพาะบิลไม่ถูกต้อง'
            return None, 'OK', None
        plate = data[6] if len(data) > 6 else None
        rule, reason = rates.resolve(bill, data[3], day, issued_at, plate=plate)
        if rule is None:
            status = 'รอเวลาออกบิล' if reason == 'รอเวลาออกบิล' else 'รอตรวจราคา'
            return None, status, reason
        return rule, 'OK', None

    def reconcile(self, db, action, include_legacy=False, entry_id=None):
        rates = PurchaseRates(db)
        conditions = [] if include_legacy else ['e.workflow=1']
        args = []
        if entry_id is not None:
            conditions.append('e.id=?')
            args.append(entry_id)
        where = 'WHERE ' + ' AND '.join(conditions) if conditions else ''
        duplicates = {row[0] for row in db.execute(
            'SELECT UPPER(TRIM(bill)) FROM entries GROUP BY UPPER(TRIM(bill)) HAVING COUNT(*)>1'
        )}
        rows = db.execute(f"""
            SELECT e.*,b.data AS latest_data,b.station AS latest_station
            FROM entries e LEFT JOIN bills b ON b.bill=(
                SELECT bill FROM bills WHERE UPPER(TRIM(bill))=UPPER(TRIM(e.bill)) ORDER BY bill LIMIT 1
            ) {where}
        """, args).fetchall()
        updated = 0
        for row in rows:
            entry = dict(row)
            latest_data = entry.pop('latest_data')
            latest_station = entry.pop('latest_station')
            issued_at = entry['issued_at']
            rule = None
            if normalize_bill(entry['bill']) in duplicates:
                status, reason = 'รอตรวจบิลซ้ำ', 'พบรายการเดิมหลายรายการสำหรับเลขบิลนี้'
                latest_data, latest_station = None, None
            elif latest_data is None:
                status, reason = 'ไม่พบข้อมูล', 'บิลไม่อยู่ในไฟล์สำนักงานล่าสุด'
            else:
                data = json.loads(latest_data)
                day = bill_date(data[2])
                if issued_at and issued_at[:10] != day:
                    issued_at = None
                rule, status, reason = self.assess(rates, normalize_bill(entry['bill']), data, issued_at, entry.get('manual_price'))

            manual = entry.get('manual_price')
            price = float(manual) if (manual is not None and status == 'OK') else (rule['price'] if rule else 0)
            changes = dict(workflow=1, status=status, hold_reason=reason, issued_at=issued_at,
                           purchase_rate_id=None if (manual is not None and status == 'OK') else (rule['id'] if rule else None),
                           price=price,
                           data=latest_data if latest_data is not None else entry['data'],
                           station=latest_station if latest_station is not None else entry['station'])
            if all(entry[key] == value for key, value in changes.items()):
                continue
            db.execute("""
                UPDATE entries SET workflow=:workflow,status=:status,hold_reason=:hold_reason,issued_at=:issued_at,
                    purchase_rate_id=:purchase_rate_id,price=:price,data=:data,station=:station WHERE id=:id
            """, {**changes, 'id':entry['id']})
            self.audit(db, entry['id'], action, entry, {**entry, **changes})
            updated += 1
        return updated

    def set_issued_time(self, entry_id, value, expected_day):
        clock = paper_time(value)
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM entries WHERE id=? AND workflow=1', (entry_id,)).fetchone()
            if row is None or not row['bill_date'] or row['status'] in ('ไม่พบข้อมูล', 'รอตรวจบิลซ้ำ'):
                raise ValueError('บิลนี้ยังระบุเวลาออกบิลไม่ได้')
            if expected_day != row['bill_date']:
                raise ValueError('วันที่ในบิลเปลี่ยนแล้ว กรุณาเปิดรายละเอียดใหม่')
            before = dict(row)
            issued_at = row['bill_date'] + 'T' + clock
            db.execute('UPDATE entries SET issued_at=? WHERE id=?', (issued_at, entry_id))
            self.audit(db, entry_id, 'paper_time', before, {**before, 'issued_at':issued_at, 'source':'บิลกระดาษ'})
            self.reconcile(db, 'reprice', entry_id=entry_id)

    @staticmethod
    def factory_rate(db, day):
        return db.execute('SELECT base,factor FROM factory_rates WHERE start<=? ORDER BY start DESC LIMIT 1',
                          (day or '0001-01-01',)).fetchone() or dict(base=890,factor=53.4)

    def dashboard(self, station='', start='', end='', status='', grade=''):
        for value in (start, end):
            if value:
                try:
                    date.fromisoformat(value)
                except ValueError:
                    raise ValueError('วันที่กรองข้อมูลไม่ถูกต้อง')
        if start and end and start > end:
            raise ValueError('วันเริ่มต้นต้องไม่เกินวันสิ้นสุด')
        if status not in ('', 'OK', 'ไม่พบข้อมูล', 'รอตรวจราคา', 'รอตรวจข้อมูล', 'รอตรวจค่าน้ำมัน',
                          'รอเวลาออกบิล', 'รอตรวจบิลซ้ำ'):
            raise ValueError('สถานะไม่ถูกต้อง')
        where, args = [], []
        for clause, value in [(STATION_SQL,station), ('bill_date>=?',start), ('bill_date<=?',end), ('status=?',status), ("CAST(json_extract(data,'$[3]') AS TEXT)=?",grade)]:
            if value:
                where.append(clause); args.append(value)
        condition = ' WHERE '+ ' AND '.join(where) if where else ''
        cte = """WITH selected AS (SELECT *,
            COALESCE(CAST(json_extract(data,'$[4]') AS REAL),0) weight,
            COALESCE(CAST(json_extract(data,'$[5]') AS REAL),0) ccs,
            COALESCE(CAST(json_extract(data,'$[7]') AS REAL),0) oil,
            COALESCE(CAST(json_extract(data,'$[8]') AS REAL),0) liters,
            COALESCE((SELECT base FROM factory_rates WHERE start<=COALESCE(entries.bill_date,'0001-01-01') ORDER BY start DESC LIMIT 1),890) factory_base,
            COALESCE((SELECT factor FROM factory_rates WHERE start<=COALESCE(entries.bill_date,'0001-01-01') ORDER BY start DESC LIMIT 1),53.4) factory_factor
            FROM entries"""+condition+"""), quoted AS (SELECT *,
                CASE WHEN workflow=0 OR (status='OK' AND price>0) THEN payout(weight,price,oil,brake) END AS current_amount,
                CASE WHEN status='OK' AND price>0 AND (paid=0 OR paid_amount IS NOT NULL)
                    THEN factory_revenue(ccs,weight,factory_base,factory_factor) END AS factory_money
            FROM selected), calculated AS (SELECT *,
                CASE WHEN paid=1 THEN paid_amount ELSE current_amount END money,
                COALESCE(sheet_profit, factory_money - CASE WHEN paid=1 THEN paid_amount ELSE current_amount END) profit
            FROM quoted) """
        aggregate = """COUNT(*) count,COALESCE(SUM(profit),0) profit,COALESCE(SUM(factory_money),0) factory_money,COALESCE(SUM(CASE WHEN profit>0 THEN profit ELSE 0 END),0) profit_positive,COALESCE(SUM(CASE WHEN profit<0 THEN -profit ELSE 0 END),0) loss,COALESCE(SUM(weight),0) weight,COALESCE(SUM(money),0) money,
            COALESCE(SUM(CASE WHEN paid=1 THEN paid_amount ELSE 0 END),0) paid_money,COALESCE(SUM(CASE WHEN paid=0 AND price>0 AND status='OK' THEN money ELSE 0 END),0) unpaid_money,COALESCE(SUM(CASE WHEN price<=0 THEN weight ELSE 0 END),0) pending_weight,
            COALESCE(SUM(CASE WHEN paid=1 THEN current_amount END),0) paid_latest,
            COALESCE(SUM(CASE WHEN paid=1 THEN current_amount-paid_amount END),0) payment_difference,
            COALESCE(SUM(CASE WHEN paid=1 AND paid_amount IS NULL THEN 1 ELSE 0 END),0) payment_review,
            COALESCE(SUM(CASE WHEN workflow=1 AND status!='OK' THEN 1 ELSE 0 END),0) pending,
            COALESCE(SUM(CASE WHEN status='ไม่พบข้อมูล' THEN 1 ELSE 0 END),0) not_found,
            COALESCE(SUM(oil),0) oil,COALESCE(SUM(liters),0) liters,
            COALESCE(SUM(weight*price),0) gross,
            COALESCE(SUM(CASE WHEN ccs>0 THEN weight*ccs ELSE 0 END)/NULLIF(SUM(CASE WHEN ccs>0 THEN weight ELSE 0 END),0),0) avg_ccs,
            COALESCE(SUM(CASE WHEN status='OK' THEN 1 ELSE 0 END),0) ok,
            COALESCE(SUM(CASE WHEN (workflow=0 AND price=0) OR status='รอตรวจราคา' THEN 1 ELSE 0 END),0) unpriced,
            COALESCE(SUM(CASE WHEN bill_date IS NULL THEN 1 ELSE 0 END),0) undated"""
        with self.connect() as db:
            db.execute('CREATE TEMP TABLE dashboard_calculated AS '+cte+'SELECT * FROM calculated',args)
            cte='WITH calculated AS (SELECT * FROM dashboard_calculated) '
            args=[]
            totals = dict(db.execute(cte+'SELECT '+aggregate+' FROM calculated',args).fetchone())
            totals['avg_price'] = totals['gross']/totals['weight'] if totals['weight'] else 0
            totals['avg_weight'] = totals['weight']/totals['count'] if totals['count'] else 0
            totals['ok_rate'] = totals['ok']*100/totals['count'] if totals['count'] else 0
            daily = [dict(r) for r in db.execute(cte+'SELECT bill_date date,COUNT(*) count,SUM(weight) weight,SUM(money) money FROM calculated WHERE bill_date IS NOT NULL GROUP BY bill_date ORDER BY bill_date',args)]
            stations = [dict(r) for r in db.execute(cte+'SELECT station,'+aggregate+' FROM calculated GROUP BY station ORDER BY weight DESC,station',args)]
            grades = [dict(r) for r in db.execute(cte+"SELECT COALESCE(CAST(json_extract(data,'$[3]') AS TEXT),'ไม่ระบุ') grade,COUNT(*) count,SUM(weight) weight FROM calculated GROUP BY grade ORDER BY weight DESC",args)]
            available = [r[0] for r in db.execute('SELECT DISTINCT station FROM entries ORDER BY 1')]
            available_grades = [r[0] for r in db.execute("SELECT DISTINCT CAST(json_extract(data,'$[3]') AS TEXT) grade FROM entries WHERE grade IS NOT NULL ORDER BY grade")]
            bounds = dict(db.execute('SELECT MIN(bill_date) start,MAX(bill_date) end,COUNT(*) total FROM entries').fetchone())
        return dict(totals=totals,daily=daily,stations=stations,grades=grades,available_stations=available,available_grades=available_grades,bounds=bounds)

    def bill_preview(self, bill):
        bill = normalize_bill(bill)
        if not re.fullmatch(r'[^/\s]+/[^/\s]+', bill):
            raise ValueError('รูปแบบบิลยังไม่สมบูรณ์')
        with self.connect() as db:
            owners = self.owner_map(db)
            saved = db.execute('SELECT * FROM entries WHERE UPPER(TRIM(bill))=? ORDER BY paid DESC,id LIMIT 1',
                               (bill,)).fetchone()
            if saved:
                return {**self.entry_view(saved, self.factory_rate(db, saved['bill_date']), owners), 'saved':True}
            record = db.execute('SELECT bill,station,data FROM bills WHERE UPPER(TRIM(bill))=?', (bill,)).fetchone()
            if not record:
                raise ValueError('ไม่พบข้อมูลบิลในฐานข้อมูล')
            data = json.loads(record['data'])
            owner = owners.get(plate_key(data[6])) if len(data) > 6 else None
        return dict(bill=bill, station=record['station'], data=data, owner=owner, saved=False)

    def dashboard_issues(self, issue, station='', start='', end='', status='', grade='', limit=300):
        issues = {
            'not_found':"status='ไม่พบข้อมูล'",
            'unpriced':"((workflow=0 AND price=0) OR status='รอตรวจราคา')",
            'pending':"(workflow=1 AND status!='OK')",
            'payment_review':"(paid=1 AND paid_amount IS NULL)",
        }
        if issue not in issues:
            raise ValueError('ประเภทรายการตรวจสอบไม่ถูกต้อง')
        # Validate the shared filters and keep issue lists consistent with Dashboard totals.
        self.dashboard(station, start, end, status, grade)
        where, args = [], []
        for clause, value in [(STATION_SQL,station), ('bill_date>=?',start), ('bill_date<=?',end), ('status=?',status), ("CAST(json_extract(data,'$[3]') AS TEXT)=?",grade)]:
            if value:
                where.append(clause); args.append(value)
        where.append(issues[issue])
        query = "SELECT * FROM entries WHERE " + ' AND '.join(where) + ' ORDER BY id DESC LIMIT ?'
        args.append(min(max(int(limit), 1), 500))
        with self.connect() as db:
            owners = self.owner_map(db)
            return [self.entry_view(row, self.factory_rate(db, row['bill_date']), owners) for row in db.execute(query,args)]

    # A hand-set state lives outside entries, because the sheet sync rewrites entries every minute.
    # 'paid' only ever comes from a recorded payment, so it always has an amount behind it.
    BILL_STATE_SQL = """CASE WHEN EXISTS(SELECT 1 FROM entries e WHERE UPPER(TRIM(e.bill))=UPPER(TRIM(b.bill)) AND e.paid=1) THEN 'paid'
                     ELSE COALESCE((SELECT m.state FROM bill_states m WHERE m.bill=UPPER(TRIM(b.bill))),
                         CASE WHEN EXISTS(SELECT 1 FROM entries e WHERE UPPER(TRIM(e.bill))=UPPER(TRIM(b.bill))) THEN 'received'
                         ELSE 'waiting' END) END"""

    def set_bill_state(self, bill, state, reason):
        bill, reason = normalize_bill(bill), normalize_text(reason)
        if state not in ('waiting', 'received', 'debt', 'lost'):
            raise ValueError('สถานะไม่ถูกต้อง')
        if not reason or len(reason) > 200:
            raise ValueError('กรุณาใส่เหตุผลที่แก้ (ไม่เกิน 200 ตัวอักษร)')
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            def current():
                return db.execute(f'SELECT {self.BILL_STATE_SQL} FROM bills b WHERE UPPER(TRIM(b.bill))=?', (bill,)).fetchone()
            row = current()
            if not row:
                raise ValueError('ไม่พบข้อมูลบิลในฐานข้อมูล')
            before = row[0]
            if before == 'paid':
                raise ValueError('บิลนี้จ่ายแล้ว ต้องยกเลิกการจ่ายในรายละเอียดบิลก่อน')
            if before == state:
                return
            db.execute('DELETE FROM bill_states WHERE bill=?', (bill,))
            # Matching the scans needs no override; keeping one would hide a later scan.
            if current()[0] != state:
                db.execute('INSERT INTO bill_states VALUES(?,?,?)', (bill, state, reason))
            self.audit(db, None, 'bill_state', dict(bill=bill, state=before), dict(bill=bill, state=state, reason=reason))

    def bill_state_history(self, bill):
        with self.connect() as db:
            return [dict(r) for r in db.execute(
                "SELECT * FROM history WHERE action='bill_state' AND json_extract(after_data,'$.bill')=? ORDER BY id DESC",
                (normalize_bill(bill),))]

    OFFICE_ISSUES = {
        'overdue': "state='waiting' AND bill_date<=date('now','+7 hours','-3 days')",
        'undated': 'bill_date IS NULL',
        'no_ccs': 'ccs<=0',
        'no_plate': "TRIM(COALESCE(plate,'')) IN ('','ไม่มีทะเบียน')",
        'oil_bills': 'oil>0',
    }

    def office_bills(self, station='', start='', end='', search='', state='', grade='', issue='', page=1):
        """Factory bills (DataBase sheet) with whether each one has been brought in / paid."""
        for value in (start, end):
            if value:
                try:
                    date.fromisoformat(value)
                except ValueError:
                    raise ValueError('วันที่กรองข้อมูลไม่ถูกต้อง')
        if start and end and start > end:
            raise ValueError('วันเริ่มต้นต้องไม่เกินวันสิ้นสุด')
        if state not in ('', 'waiting', 'received', 'debt', 'lost', 'paid'):
            raise ValueError('สถานะไม่ถูกต้อง')
        if issue and issue not in self.OFFICE_ISSUES:
            raise ValueError('รายการตรวจสอบไม่ถูกต้อง')
        page = max(1, int(page or 1))
        where, args = [], []
        for clause, value in [(STATION_SQL, station), ('bill_date>=?', start), ('bill_date<=?', end),
                              ('state=?', state), ('grade=?', grade)]:
            if value:
                where.append(clause); args.append(value)
        if issue:
            where.append(self.OFFICE_ISSUES[issue])
        if search:
            where.append("(instr(LOWER(bill),LOWER(?))>0 OR instr(LOWER(COALESCE(plate,'')),LOWER(?))>0 OR instr(quota,?)>0)")
            args += [search] * 3
        # shortcut: computes bill_date for every bill per request; add a bills.bill_date column if it gets slow.
        cte = f"""WITH base AS (SELECT b.bill,b.station,b.data,
                normalize_bill_date(json_extract(b.data,'$[2]')) bill_date,
                CAST(COALESCE(json_extract(b.data,'$[0]'),'') AS TEXT) quota,
                json_extract(b.data,'$[6]') plate,
                (SELECT CASE WHEN g LIKE '%.0' THEN substr(g,1,length(g)-2) ELSE g END
                 FROM (SELECT CAST(COALESCE(json_extract(b.data,'$[3]'),'') AS TEXT) g)) grade,
                COALESCE(CAST(json_extract(b.data,'$[4]') AS REAL),0) weight,
                COALESCE(CAST(json_extract(b.data,'$[5]') AS REAL),0) ccs,
                COALESCE(CAST(json_extract(b.data,'$[7]') AS REAL),0) oil,
                COALESCE(CAST(json_extract(b.data,'$[8]') AS REAL),0) liters,
                {self.BILL_STATE_SQL} state,
                (SELECT m.reason FROM bill_states m WHERE m.bill=UPPER(TRIM(b.bill))) reason
            FROM bills b)"""
        aggregate = """COUNT(*) count,COALESCE(SUM(weight),0) weight,COALESCE(SUM(oil),0) oil,COALESCE(SUM(liters),0) liters,
            COALESCE(SUM(CASE WHEN ccs>0 THEN weight*ccs END)/NULLIF(SUM(CASE WHEN ccs>0 THEN weight END),0),0) avg_ccs,
            COALESCE(SUM(state='waiting'),0) waiting,COALESCE(SUM(CASE WHEN state='waiting' THEN weight END),0) waiting_weight,
            COALESCE(SUM(state='received'),0) received,COALESCE(SUM(CASE WHEN state='received' THEN weight END),0) received_weight,
            COALESCE(SUM(state='debt'),0) debt,COALESCE(SUM(CASE WHEN state='debt' THEN weight END),0) debt_weight,
            COALESCE(SUM(state='lost'),0) lost,COALESCE(SUM(CASE WHEN state='lost' THEN weight END),0) lost_weight,
            COALESCE(SUM(state='paid'),0) paid,COALESCE(SUM(CASE WHEN state='paid' THEN weight END),0) paid_weight"""
        checks = ','.join(f'COALESCE(SUM({rule}),0) {name}' for name, rule in self.OFFICE_ISSUES.items())
        with self.connect() as db:
            db.execute('CREATE TEMP TABLE office_base AS ' + cte + ' SELECT * FROM base')
            db.execute('CREATE TEMP TABLE office_selected AS SELECT * FROM office_base'
                       + (' WHERE ' + ' AND '.join(where) if where else ''), args)
            totals = dict(db.execute(f"""SELECT {aggregate},{checks},COUNT(DISTINCT station) stations,
                MIN(bill_date) first_date,MAX(bill_date) last_date FROM office_selected""").fetchone())
            totals['avg_weight'] = totals['weight'] / totals['count'] if totals['count'] else 0
            stations = [dict(r) for r in db.execute(
                'SELECT station,' + aggregate + ' FROM office_selected GROUP BY station ORDER BY weight DESC,station')]
            daily = [dict(r) for r in db.execute(
                'SELECT bill_date date,COUNT(*) count,SUM(weight) weight FROM office_selected '
                'WHERE bill_date IS NOT NULL GROUP BY bill_date ORDER BY bill_date')]
            grades = [dict(r) for r in db.execute(
                "SELECT CASE grade WHEN '' THEN 'ไม่ระบุ' ELSE grade END grade,COUNT(*) count,SUM(weight) weight "
                'FROM office_selected GROUP BY 1 ORDER BY weight DESC')]
            rows = []
            for r in db.execute('SELECT bill,station,data,bill_date,state,reason FROM office_selected '
                                "ORDER BY bill_date IS NULL,bill_date DESC,station,"
                                "CAST(substr(bill,instr(bill,'/')+1) AS INTEGER) DESC LIMIT 100 OFFSET ?", ((page-1)*100,)):
                rows.append(dict(bill=r['bill'], station=r['station'], bill_date=r['bill_date'],
                                 state=r['state'], reason=r['reason'], data=json.loads(r['data'])))
            available = [r[0] for r in db.execute('SELECT DISTINCT station FROM office_base ORDER BY 1')]
            available_grades = [r[0] for r in db.execute("SELECT DISTINCT grade FROM office_base WHERE grade!='' ORDER BY 1")]
            bounds = dict(db.execute('SELECT MIN(bill_date) start,MAX(bill_date) end,COUNT(*) total FROM office_base').fetchone())
            office = db.execute('SELECT sent_at,created FROM office_imports ORDER BY id DESC LIMIT 1').fetchone()
        return dict(totals=totals, stations=stations, daily=daily, grades=grades, rows=rows, page=page,
                    available_stations=available, available_grades=available_grades, bounds=bounds,
                    office=dict(office) if office else None)

    def missing_bills(self, hand='', station=''):
        """Unscanned factory bills, split by likely reason, compared with a hand-calculated weight."""
        hand = numeric(str(hand).replace(',', '').strip()) if str(hand or '').strip() else None
        if hand is not None and hand < 0:
            raise ValueError('ยอดคิดมือต้องไม่ติดลบ')
        with self.connect() as db:
            bills = db.execute('SELECT bill,station,data FROM bills').fetchall()
            # Bills marked by hand as claimed count like scanned ones; debt and lost bills are neither counted nor missing.
            entries = db.execute("""SELECT bill,station,data FROM entries UNION ALL
                SELECT b.bill,b.station,b.data FROM bills b JOIN bill_states m ON m.bill=UPPER(TRIM(b.bill))
                WHERE m.state='received' AND NOT EXISTS(SELECT 1 FROM entries e WHERE UPPER(TRIM(e.bill))=m.bill)""").fetchall()
            aside = {r[0] for r in db.execute("SELECT bill FROM bill_states WHERE state IN ('debt','lost')")}

        def item(row):
            data, bill = json.loads(row['data']), normalize_bill(row['bill'])
            book, _, number = bill.partition('/')
            quota = str(data[0] or '')
            return dict(bill=bill, station=row['station'], bill_date=bill_date(data[2]), weight=numeric(data[4]),
                        quota=quota[:-2] if quota.endswith('.0') else quota, book=book,
                        number=int(number) if number.isdecimal() else 0)

        def total(items):
            return dict(count=len(items), weight=float(sum(i['weight'] for i in items)))

        def public(i, **extra):
            return dict({key: i[key] for key in ('bill', 'station', 'bill_date', 'quota')}, weight=float(i['weight']), **extra)

        scanned = [item(r) for r in entries]
        have = {i['bill'] for i in scanned} | aside
        picked = set(station.split('\n')) if station else None
        def chosen(i):
            return picked is None or i['station'] in picked or (i['station'][:1].isdigit() and i['station'].split(' ')[0] in picked)
        last, quotas = {}, set()
        for i in scanned:
            last[i['book']] = max(last.get(i['book'], 0), i['number'])
            quotas.add((i['book'], i['quota']))
        active = sorted({i['station'] for i in scanned})
        scanned = [i for i in scanned if chosen(i)]
        waiting = [i for i in map(item, bills) if i['bill'] not in have and chosen(i)]
        groups = dict(dropped=[], other=[], pending=[], unused=[])
        for i in sorted(waiting, key=lambda i: (i['station'], i['number'])):
            if i['book'] not in last:
                kind = 'unused'  # nothing from this station was ever scanned, so it is probably not ours
            elif (i['book'], i['quota']) not in quotas:
                kind = 'other'
            else:
                kind = 'dropped' if i['number'] < last[i['book']] else 'pending'
            groups[kind].append(i)

        system = total(scanned)
        result = dict(system=system, stations=active, hand=None, diff=None, remaining=None, matches=[],
                      groups={k: dict(total(v), rows=[] if k == 'unused' else [public(i) for i in v])
                              for k, v in groups.items()})
        if hand is not None:
            diff = hand - sum(i['weight'] for i in scanned)
            remaining = diff - sum(i['weight'] for i in groups['dropped'])
            targets = {t for t in (abs(diff), remaining) if t > Decimal('0.01')}
            def near(i):
                return any(abs(i['weight'] - t) <= Decimal('0.005') for t in targets)
            # A scanned bill of that weight may be counted twice (or skipped) by hand; an unscanned one only adds weight.
            result.update(hand=float(hand), diff=float(diff), remaining=float(remaining), matches=(
                [public(i, received=False) for k in ('dropped', 'other', 'pending') for i in groups[k] if diff > 0 and near(i)]
                + [public(i, received=True) for i in scanned if near(i)])[:20])
        return result

    def import_excel(self, path, include_entries=False):
        book = openpyxl.load_workbook(path, read_only=True, data_only=True)
        try:
            if 'DataBase' in book.sheetnames:
                source_sheet = book['DataBase']
            elif len(book.sheetnames) == 1:
                source_sheet = book[book.sheetnames[0]]
            else:
                raise ValueError('ไฟล์ต้องมีชีต DataBase')
            count = duplicates = imported = 0
            with self.connect() as db:
                db.execute('BEGIN IMMEDIATE')
                if db.execute('SELECT 1 FROM office_imports LIMIT 1').fetchone():
                    raise ValueError('กรุณานำเข้าผ่านหน้าตรวจไฟล์รายวัน หรือระบุ --office-sent-at')
                db.execute('DELETE FROM bills')
                db.execute('DELETE FROM stations')
                for row in source_sheet.iter_rows(values_only=True):
                    if len(row) < 14:
                        continue
                    bill = str(row[2] or '').strip()
                    if '/' not in bill:
                        continue
                    code = bill.split('/')[0][-3:]
                    station = 'รวมโรงงาน' if code == '000' else str(row[4] or '').strip()
                    if not station:
                        continue
                    data = [row[i] for i in MAP]
                    saved = db.execute('INSERT OR IGNORE INTO bills VALUES(?,?,?)', (bill, station, json.dumps(data, ensure_ascii=False, default=str))).rowcount
                    count += saved
                    duplicates += 1 - saved
                    db.execute('INSERT OR IGNORE INTO stations VALUES(?,?)', (code, station))
                if not count:
                    raise ValueError('ไม่พบข้อมูลบิลที่นำเข้าได้')
                if include_entries:
                    for sheet in book:
                        if sheet.title in (source_sheet.title, 'BillIndex'):
                            continue
                        for row in sheet.iter_rows(min_row=3, values_only=True):
                            if len(row) < 20:
                                continue
                            bill = normalize_bill(row[19] or row[1])
                            if '/' not in bill:
                                continue
                            if db.execute('SELECT 1 FROM entries WHERE UPPER(TRIM(bill))=?', (bill,)).fetchone():
                                continue
                            source = db.execute('SELECT * FROM bills WHERE bill=?', (bill,)).fetchone()
                            station = source['station'] if source else sheet.title
                            data = source['data'] if source else json.dumps(list(row[:9]), ensure_ascii=False, default=str)
                            imported += db.execute('INSERT OR IGNORE INTO entries(station,bill,data,price,brake,status,run) VALUES(?,?,?,?,?,?,?)', (station,bill,data,float(numeric(row[9])),float(numeric(row[10])),'OK' if source else 'ไม่พบข้อมูล',run_number(bill))).rowcount
                db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', ('source', Path(path).name))
                db.execute("INSERT OR REPLACE INTO metadata VALUES('legacy_import_revision',?)", (uuid.uuid4().hex,))
            return dict(bills=count, duplicates=duplicates, entries=imported)
        finally:
            book.close()

    def scan(self, bill, price=0, brake=0, *, managed=False):
        bill = normalize_bill(bill)
        if not re.fullmatch(r'[^/\s]+/[^/\s]+', bill):
            raise ValueError('รูปแบบบิลผิด ต้องมีเลขบิลคั่นด้วย /')
        price = 0 if managed else float(numeric(price))
        brake = float(numeric(brake))
        if price < 0:
            raise ValueError('ราคาต้องไม่ติดลบ')
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            owners = self.owner_map(db)
            saved = db.execute('SELECT * FROM entries WHERE UPPER(TRIM(bill))=? ORDER BY paid DESC,id LIMIT 1',
                               (bill,)).fetchone()
            if saved:
                if managed:
                    db.execute('UPDATE failed_scans SET resolved=1 WHERE UPPER(TRIM(bill))=?', (bill,))
                    return {**self.entry_view(saved, self.factory_rate(db, saved['bill_date']), owners), 'saved':True}
                raise ValueError('ข้อมูลซ้ำ: บิลนี้ลงรายการแล้ว')
            record = db.execute('SELECT * FROM bills WHERE UPPER(TRIM(bill))=? ORDER BY bill LIMIT 1', (bill,)).fetchone()
            if not record:
                if db.execute('SELECT 1 FROM office_missing WHERE bill=?', (bill,)).fetchone():
                    raise ValueError('บิลนี้ไม่อยู่ในไฟล์สำนักงานล่าสุด')
                raise ValueError('ไม่พบข้อมูลบิลในฐานข้อมูล')
            data = json.loads(record['data'])
            rule, status, reason = self.assess(PurchaseRates(db), bill, data, None) if managed else (None, 'OK', None)
            if rule:
                price = rule['price']
            cur = db.execute("""
                INSERT INTO entries(station,bill,data,price,brake,run,workflow,status,hold_reason,purchase_rate_id)
                VALUES(?,?,?,?,?,?,?,?,?,?)
            """, (record['station'],bill,record['data'],price,brake,run_number(bill),int(managed),status,reason,
                  rule['id'] if rule else None))
            saved = db.execute('SELECT * FROM entries WHERE id=?', (cur.lastrowid,)).fetchone()
            if managed:
                db.execute('UPDATE failed_scans SET resolved=1 WHERE UPPER(TRIM(bill))=?', (bill,))
            return {**self.entry_view(saved, self.factory_rate(db, saved['bill_date']), owners), 'saved':False}

    def state(self, station='', search='', page=1, order='newest', quick=''):
        page = max(1, int(page))
        where = ' WHERE 1=1'
        args = []
        if station:
            where += ' AND station=?'; args.append(station)
        if search:
            where += ' AND ' + SEARCH_SQL; args.extend(search_args(search))
        quick_sql = {
            'unpaid': "paid=0 AND status='OK' AND (workflow=0 OR price>0)",
            'paid': 'paid=1',
            'attention': "(status!='OK' OR (paid=1 AND paid_amount IS NULL) OR (workflow=0 AND price<=0))",
            'unassigned': "plate_key(json_extract(data,'$[6]'))!='' AND TRIM(COALESCE(json_extract(data,'$[6]'),''))!='ไม่มีทะเบียน' AND NOT EXISTS(SELECT 1 FROM vehicles v WHERE v.plate_key=plate_key(json_extract(entries.data,'$[6]')))",
        }.get(quick)
        if quick_sql:
            where += ' AND ' + quick_sql
        sort = {'newest':'id DESC','asc':'run ASC,id ASC','desc':'run DESC,id DESC'}.get(order,'id DESC')
        with self.connect() as db:
            owners = self.owner_map(db)
            rows = db.execute('SELECT * FROM entries'+where+' ORDER BY '+sort+' LIMIT 100 OFFSET ?', args+[(page-1)*100]).fetchall()
            totals = db.execute("""SELECT COUNT(*) count,SUM(CAST(json_extract(data,'$[4]') AS REAL)) weight,
                SUM(CASE WHEN paid=1 THEN paid_amount WHEN workflow=0 OR (status='OK' AND price>0)
                THEN payout(CAST(json_extract(data,'$[4]') AS REAL),price,
                            CAST(json_extract(data,'$[7]') AS REAL),brake) END) money FROM entries"""+where,args).fetchone()
            stations = [r[0] for r in db.execute('SELECT DISTINCT station FROM entries ORDER BY 1')]
            source = db.execute('SELECT value FROM metadata WHERE key=\'source\'').fetchone()
            records = []
            for row in rows:
                records.append(self.entry_view(row, self.factory_rate(db, row['bill_date']), owners))
            office = db.execute('SELECT sent_at,created FROM office_imports ORDER BY id DESC LIMIT 1').fetchone()
            failed_count = db.execute('SELECT COUNT(*) FROM failed_scans WHERE resolved=0').fetchone()[0]
            return dict(entries=records,stations=stations,totals=dict(totals),page=page,
                        db_count=db.execute('SELECT COUNT(*) FROM bills').fetchone()[0],source=source[0] if source else '',
                        office=dict(office) if office else None,failed_count=failed_count)

    def update(self, id, price, brake):
        with self.connect() as db:
            if not db.execute('UPDATE entries SET price=?,brake=? WHERE id=?',(float(numeric(price)),float(numeric(brake)),id)).rowcount:
                raise ValueError('ไม่พบรายการ')

    def delete(self, id):
        with self.connect() as db:
            db.execute('DELETE FROM entries WHERE id=?',(id,))

    def recheck(self):
        updated = 0
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            for row in db.execute('SELECT id,bill FROM entries WHERE workflow=0').fetchall():
                source = db.execute('SELECT data FROM bills WHERE bill=?',(row['bill'],)).fetchone()
                if source:
                    db.execute('UPDATE entries SET data=?,status=\'OK\' WHERE id=?',(source['data'],row['id'])); updated += 1
                else:
                    db.execute('UPDATE entries SET status=\'ไม่พบข้อมูล\' WHERE id=?',(row['id'],))
            updated += self.reconcile(db, 'recheck')
        return updated
