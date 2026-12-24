from collections import OrderedDict
import hashlib
import json
from pathlib import Path
import re
import time
import uuid
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile

import openpyxl
from openpyxl.utils.exceptions import InvalidFileException

from .core import HEADERS, MAP
from .purchase import local_timestamp, normalize_bill, station_code


PAGE_SIZE = 25
HEADINGS = {
    2: ('เลขที่บิลรับอ้อย', 'เลขบิล'),
    4: ('จุดรับซื้อ', 'สถานี'),
    5: ('วันที่', 'วันที่ออกบิล'),
    6: ('เกรดอ้อย', 'เกรด'),
    9: ('น้ำหนักอ้อยสุทธิ', 'น้ำหนักสุทธิ', 'สุทธิ'),
    10: ('CCS',),
    12: ('ราคาน้ำมันรวม', 'ค่าน้ำมันรวม', 'น้ำมัน'),
    13: ('จำนวนน้ำมัน(ลิตร)', 'จำนวนน้ำมันลิตร', 'ลิตร'),
}


class ImportConflict(ValueError):
    pass


def _header_matches(header):
    return bool(header) and len(header) >= 14 and all(
        re.sub(r'\s+', '', str(header[index] or '')).lower()
        in tuple(name.lower() for name in names) for index, names in HEADINGS.items()
    )


def _select_sheet(book):
    candidates = ['DataBase'] if 'DataBase' in book.sheetnames else list(book.sheetnames)
    for name in candidates:
        rows = book[name].iter_rows(max_col=14, values_only=True)
        for first in (1, 2):
            header = next(rows, ())
            if _header_matches(header):
                return rows, first
    if 'DataBase' in book.sheetnames:
        raise ValueError('หัวคอลัมน์ชีต DataBase ไม่ตรงกับไฟล์สำนักงาน')
    raise ValueError('ไม่พบชีตที่มีหัวคอลัมน์ตรงกับไฟล์สำนักงาน')


def read_bills(path):
    try:
        book = openpyxl.load_workbook(path, read_only=True, data_only=True)
    except (BadZipFile, InvalidFileException, KeyError, OSError, ValueError):
        raise ValueError('อ่านไฟล์ Excel ไม่ได้ กรุณาเลือกไฟล์ .xlsx จากสำนักงาน') from None
    try:
        return parse_bills(*_select_sheet(book))
    except (BadZipFile, ParseError, OSError):
        raise ValueError('อ่านข้อมูลในชีต DataBase ไม่ได้') from None
    finally:
        book.close()


def parse_bills(rows, first, last_wins=False):
    bills, duplicates = {}, 0
    for number, row in enumerate(rows, first + 1):
        bill = normalize_bill(row[2])
        if not bill and all(value in (None, '') for value in (row[3], row[4], row[5], row[6], row[11])):
            continue
        if not re.fullmatch(r'[^/\s]+/[^/\s]+', bill):
            raise ValueError(f'เลขบิลไม่ถูกต้องที่แถว {number}')
        code = station_code(bill)
        station = 'รวมโรงงาน' if code == '000' else str(row[4] or '').strip()
        if not station:
            raise ValueError(f'ขาดชื่อสถานีที่แถว {number} ({bill})')
        data = [row[index] for index in MAP]
        data[1] = bill
        record = station, json.dumps(data, ensure_ascii=False, default=str)
        old = bills.get(bill)
        if old is not None:
            if last_wins:
                bills[bill] = record
            elif change_fields(old, record):
                raise ValueError(f'เลขบิล {bill} ซ้ำและข้อมูลขัดกันที่แถว {number}')
            duplicates += 1
            continue
        bills[bill] = record
    if not bills:
        raise ValueError('ไม่พบข้อมูลบิลที่นำเข้าได้')
    return bills, duplicates


def change_fields(before, after):
    if before == after:
        return []
    previous, latest = json.loads(before[1]), json.loads(after[1])
    return [
        dict(field=label,before=old,after=new)
        for label, old, new in zip(['สถานี', *HEADERS], [before[0], *previous], [after[0], *latest])
        if old != new
    ]


def file_hash(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


class OfficeImports:
    def __init__(self, store, operations):
        self.store = store
        self.operations = operations
        self.drafts = OrderedDict()

    @staticmethod
    def current(db):
        return db.execute('SELECT revision,name,sent_at FROM office_imports ORDER BY id DESC LIMIT 1').fetchone()

    @staticmethod
    def existing(db, sha256):
        row = db.execute('SELECT summary FROM office_imports WHERE sha256=?', (sha256,)).fetchone()
        return {**json.loads(row['summary']), 'already_imported':True} if row else None

    def preview(self, path, name, sent_at):
        path = Path(path)
        return self.preview_bills(lambda: read_bills(path), file_hash(path), name, sent_at)

    def preview_bills(self, load, sha256, name, sent_at):
        sent_at = local_timestamp(sent_at)
        with self.store.connect() as db:
            db.execute('BEGIN')
            if existing := self.existing(db, sha256):
                return existing
            current = self.current(db)
            if current and sent_at < current['sent_at']:
                raise ImportConflict('ไฟล์นี้มีวันเวลาส่งเก่ากว่ารอบล่าสุด')
            previous = {
                normalize_bill(row['bill']):(row['station'],row['data'])
                for row in db.execute('SELECT bill,station,data FROM bills ORDER BY bill')
            }
            missing_before = {row[0] for row in db.execute('SELECT bill FROM office_missing')}
            baseline = self.source_identity(db, current)

        bills, duplicates = load()
        missing = {bill:record for bill, record in previous.items() if bill not in bills}
        changes = dict(added=[],changed=[],missing=sorted(missing))
        fields = {}
        for bill in sorted(bills):
            if bill not in previous:
                changes['added'].append(bill)
            elif difference := change_fields(previous[bill], bills[bill]):
                changes['changed'].append(bill)
                fields[bill] = difference
        token = uuid.uuid4().hex
        summary = dict(
            name=name,sent_at=sent_at,bills=len(bills),duplicates=duplicates,
            previous=dict(current) if current else None,
            counts={kind:len(items) for kind, items in changes.items()},
            returned=sum(bill in missing_before for bill in changes['added']),
        )
        self.drafts[token] = dict(
            created=time.monotonic(),baseline=baseline,sha256=sha256,bills=bills,
            missing=missing,changes=changes,fields=fields,summary=summary,
        )
        while len(self.drafts) > 3:
            self.drafts.popitem(last=False)
        return {**summary,'token':token,**self.details(token,'added',1)}

    @staticmethod
    def source_identity(db, current):
        if current:
            return current['revision']
        row = db.execute("SELECT value FROM metadata WHERE key='legacy_import_revision'").fetchone()
        return row[0] if row else None

    def draft(self, token):
        draft = self.drafts.get(token)
        if not draft or time.monotonic() - draft['created'] > 1800:
            self.drafts.pop(token, None)
            raise ImportConflict('หมดเวลาตรวจไฟล์ กรุณาเปิดผลต่างใหม่')
        return draft

    def details(self, token, kind, page):
        draft = self.draft(token)
        if kind not in draft['changes'] or page < 1:
            raise ValueError('รูปแบบรายการผลต่างไม่ถูกต้อง')
        bills = draft['changes'][kind]
        source = draft['missing'] if kind == 'missing' else draft['bills']
        items = [
            dict(bill=bill,station=source[bill][0],fields=draft['fields'].get(bill,[]))
            for bill in bills[(page-1)*PAGE_SIZE:page*PAGE_SIZE]
        ]
        return dict(items=items,kind=kind,page=page,pages=max(1,(len(bills)+PAGE_SIZE-1)//PAGE_SIZE))

    def commit(self, token, backup=True):
        draft = self.draft(token)
        summary = draft['summary']
        with self.store.connect() as db:
            if existing := self.existing(db,draft['sha256']):
                return existing
        if backup:
            self.operations.backup('before-office-import')
        with self.store.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if existing := self.existing(db,draft['sha256']):
                return existing
            current = self.current(db)
            if self.source_identity(db,current) != draft['baseline']:
                raise ImportConflict('มีการยืนยันไฟล์รอบอื่นแล้ว กรุณาตรวจผลต่างใหม่')
            db.execute('DELETE FROM bills')
            db.execute('DELETE FROM stations')
            db.executemany('INSERT INTO bills VALUES(?,?,?)',
                           ((bill,*record) for bill, record in draft['bills'].items()))
            db.executemany('INSERT OR IGNORE INTO stations VALUES(?,?)',
                           ((station_code(bill),record[0]) for bill, record in draft['bills'].items()))
            db.executemany("""
                INSERT INTO office_missing VALUES(?,?,?,?)
                ON CONFLICT(bill) DO UPDATE SET station=excluded.station,data=excluded.data,revision=excluded.revision
            """, ((bill,*record,token) for bill, record in draft['missing'].items()))
            db.execute('DELETE FROM office_missing WHERE bill IN (SELECT bill FROM bills)')
            db.execute("INSERT OR REPLACE INTO metadata VALUES('source',?)", (summary['name'],))
            result = {**summary, 'updated':self.store.reconcile(db,'office_update',include_legacy=True)}
            db.execute('INSERT INTO office_imports(revision,sha256,name,sent_at,summary) VALUES(?,?,?,?,?)',
                       (token,draft['sha256'],summary['name'],summary['sent_at'],json.dumps(result,ensure_ascii=False)))
            self.store.audit(db,None,'import',None,result)
        return result
