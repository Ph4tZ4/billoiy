"""Mirror the office Google Sheet (DataBase + station sheets) into the web app every minute."""
import hashlib
import json
import re
import threading
import time
from datetime import date, datetime, timedelta, timezone
from urllib.parse import quote, urlencode
from urllib.request import urlopen

from .core import Store, numeric, run_number
from .office import _header_matches, parse_bills
from .purchase import normalize_bill

API = 'https://sheets.googleapis.com/v4/spreadsheets/'
SKIP = ('DataBase', 'BillIndex')
SCAN_HEADER = 'ช่องยิงบาร์โค้ด'
NOTE = 'Google Sheet'
EPOCH = datetime(1899, 12, 30)  # Sheets/Excel serial day 0


def _get(url):
    with urlopen(url, timeout=60) as response:
        return json.load(response)


def _batch(base, key, ranges):
    query = urlencode([('ranges', r) for r in ranges] + [
        ('valueRenderOption', 'UNFORMATTED_VALUE'), ('dateTimeRenderOption', 'SERIAL_NUMBER'), ('key', key)])
    return [v.get('values', []) for v in _get(f'{base}/values:batchGet?{query}')['valueRanges']]


def fetch(sheet_id, key):
    base = API + quote(sheet_id)
    titles = [s['properties']['title'] for s in _get(f'{base}?fields=sheets.properties.title&key={quote(key)}')['sheets']]
    stations = ["'" + t.replace("'", "''") + "'!" for t in titles if t not in SKIP]
    # Price (J) is pre-filled far below the data, so read A:I and T first and J:R only for rows in use.
    first = _batch(base, key, ['DataBase!A1:N'] + [s + c for s in stations for c in ('A2:I', 'T2:T')])
    tables = {'DataBase': first[0]}
    heads = [(s, first[1 + 2*i], first[2 + 2*i]) for i, s in enumerate(stations)]
    heads = [(s, a, t) for s, a, t in heads if len(t) > 1 or len(a) > 1]
    prices = _batch(base, key, [f'{s}J2:R{max(len(a), len(t)) + 1}' for s, a, t in heads]) if heads else []
    for (s, a, t), jk in zip(heads, prices):
        tables[s[1:-2].replace("''", "'")] = [
            _cells(a, i, 9) + _cells(jk, i, 9) + [''] + _cells(t, i, 1) for i in range(max(len(a), len(t)))]
    return tables


def _cells(rows, i, width):
    row = rows[i][:width] if i < len(rows) else []
    return row + [''] * (width - len(row))


def _row(values, width, date_col):
    """Pad API rows and turn serial dates into datetimes, so JSON matches what openpyxl gives for .xlsx."""
    row = [None if v == '' else v for v in values[:width]] + [None] * (width - len(values))
    if isinstance(row[date_col], (int, float)) and not isinstance(row[date_col], bool):
        row[date_col] = EPOCH + timedelta(days=row[date_col])
    return row


def _bills(values):
    rows = [_row(r, 14, 5) for r in values]
    for first in (1, 2):
        if len(rows) >= first and _header_matches(rows[first - 1]):
            # The office appends corrected rows below the old ones, so the lowest row is the current one.
            return parse_bills(iter(rows[first:]), first, last_wins=True)
    raise ValueError('หัวคอลัมน์ชีต DataBase ไม่ตรงกับไฟล์สำนักงาน')


def _number(value):
    try:
        return float(numeric(value))
    except ValueError:
        return 0.0


def _scans(tables):
    scans = {}
    for title, values in tables.items():
        if title in SKIP or not values or len(values[0]) < 20 or values[0][19] != SCAN_HEADER:
            continue
        for values_row in values[1:]:
            row = _row(values_row, 20, 2)
            bill = normalize_bill(row[19] or row[1])
            if re.fullmatch(r'[^/\s]+/[^/\s]+', bill):
                scans.setdefault(bill, (title, row))
    return scans


def sync_entries(store, scans, max_delete):
    added = updated = deleted = 0
    warning = None
    with store.connect() as db:
        db.execute('BEGIN IMMEDIATE')
        rows = db.execute('SELECT * FROM entries ORDER BY paid DESC,id').fetchall()
        entries = {}
        for row in rows:
            entries.setdefault(normalize_bill(row['bill']), row)
        for bill, (title, row) in scans.items():
            price, brake = _number(row[9]), _number(row[10])
            profit = row[17] if isinstance(row[17], (int, float)) and not isinstance(row[17], bool) else None  # sheet R wins
            manual = price if price > 0 else None
            note = NOTE if manual else None
            entry = entries.get(bill)
            if entry is None:
                record = db.execute('SELECT station,data FROM bills WHERE UPPER(TRIM(bill))=? ORDER BY bill LIMIT 1',
                                    (bill,)).fetchone()
                station, data = (record['station'], record['data']) if record else (
                    title, json.dumps(row[:9], ensure_ascii=False, default=str))
                entry_id = db.execute("""
                    INSERT INTO entries(station,bill,data,price,brake,run,workflow,status,manual_price,manual_note,sheet_profit)
                    VALUES(?,?,?,0,?,?,1,?,?,?,?)
                """, (station, bill, data, brake, run_number(bill), 'OK' if record else 'ไม่พบข้อมูล',
                      manual, note, profit)).lastrowid
                Store.audit(db, entry_id, 'sheet_add', None, dict(bill=bill, brake=brake, manual_price=manual))
                added += 1
            elif entry['sheet_profit'] != profit:
                db.execute('UPDATE entries SET sheet_profit=? WHERE id=?', (profit, entry['id']))
            if entry is None:
                pass
            elif not entry['paid'] and (entry['brake'] != brake or entry['manual_price'] != manual):
                entry_id = entry['id']
                db.execute('UPDATE entries SET brake=?,manual_price=?,manual_note=? WHERE id=?',
                           (brake, manual, note, entry_id))
                Store.audit(db, entry_id, 'sheet_update', dict(entry), dict(brake=brake, manual_price=manual))
                updated += 1
            else:
                continue
            store.reconcile(db, 'sheet_sync', include_legacy=True, entry_id=entry_id)
        stale = [row for row in rows if not row['paid'] and normalize_bill(row['bill']) not in scans]
        if len(stale) > max_delete:
            # Many rows vanishing at once looks like a deleted/renamed sheet, not real un-scans.
            warning = f'ไม่ลบ {len(stale)} รายการที่หายจากชีต (เกิน {max_delete})'
        else:
            for row in stale:
                db.execute('DELETE FROM entries WHERE id=?', (row['id'],))
                Store.audit(db, row['id'], 'sheet_delete', dict(row), None)
                deleted += 1
    return dict(added=added, updated=updated, deleted=deleted), warning


def sync_once(store, office, ops, lock, tables, max_missing=20, max_delete=20):
    result, warnings = {}, []
    with lock:
        if not list(ops.folder.glob(date.today().isoformat() + '-*.sqlite3')):
            ops.backup('daily')
    try:
        bills = _bills(tables.get('DataBase', []))
        sha256 = hashlib.sha256(json.dumps(sorted(bills[0].items()), ensure_ascii=False).encode()).hexdigest()
        sent_at = (datetime.now(timezone.utc) + timedelta(hours=7)).strftime('%Y-%m-%dT%H:%M:%S')
        draft = office.preview_bills(lambda: bills, sha256, NOTE, sent_at)
        token, counts = draft.get('token'), draft.get('counts', {})
        try:
            if token and counts['missing'] > max_missing:
                warnings.append(f"ไม่อัปเดตบิล: {counts['missing']} บิลหายจาก DataBase (เกิน {max_missing})")
            elif token and any(counts.values()):
                with lock:
                    office.commit(token, backup=False)
                result['bills'] = counts
        finally:
            office.drafts.pop(token, None)
    except ValueError as error:
        warnings.append(f'บิล: {error}')
    with lock:
        entries, warning = sync_entries(store, _scans(tables), max_delete)
    if any(entries.values()):
        result['entries'] = entries
    if warning:
        warnings.append(warning)
    if warnings:
        result['warnings'] = warnings
    return result


def start(store, office, ops, lock, sheet_id, key, every=60):
    # shortcut: downloads the whole sheet every minute; past ~50k rows check Drive modifiedTime first.
    def run():
        while True:
            try:
                result = sync_once(store, office, ops, lock, fetch(sheet_id, key))
                if result:
                    print('sheet sync:', json.dumps(result, ensure_ascii=False), flush=True)
            except Exception as error:  # keep the loop alive; the next minute retries
                print('sheet sync failed:', type(error).__name__, error, flush=True)
            time.sleep(every)
    threading.Thread(target=run, daemon=True, name='sheet-sync').start()
