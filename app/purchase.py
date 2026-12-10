from bisect import bisect_right
from collections import defaultdict
from datetime import datetime, time
from decimal import Decimal, InvalidOperation
import re
from urllib.parse import unquote

_BILL_UPPER = str.maketrans('abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ')
_QR_BILL_RE = re.compile(r'[?&]n=([^&]+)', re.IGNORECASE)


def normalize_bill(value):
    text = str(value or '').strip()
    if '?' in text or text.lower().startswith('http'):
        match = _QR_BILL_RE.search(text)
        if match:
            text = unquote(match.group(1)).strip()
    return text.translate(_BILL_UPPER)


def normalize_text(value):
    return re.sub(r'\s+', ' ', str(value or '').strip())


def plate_key(value):
    return re.sub(r'\s+', '', str(value or '').strip()).upper()


def station_code(bill):
    return bill.split('/', 1)[0][-3:]


def grade_code(value):
    value = str(value if value is not None else '').strip()
    if not re.fullmatch(r'\d{1,12}(?:\.\d{1,8})?', value):
        return value
    try:
        number = Decimal(value)
        if number.is_finite():
            return format(number.normalize(), 'f')
    except InvalidOperation:
        pass
    return value


def local_timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(
        r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?', value
    ):
        raise ValueError('กรุณาระบุวันที่และเวลาไทย')
    try:
        result = datetime.fromisoformat(value)
    except ValueError:
        raise ValueError('กรุณาระบุวันที่และเวลาไทย') from None
    if result.year >= 2400:
        result = result.replace(year=result.year - 543)
    return result.isoformat(timespec='seconds')


def paper_time(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{2}:\d{2}(?::\d{2})?', value):
        raise ValueError('กรุณาระบุเวลาออกบิลจากเอกสาร')
    try:
        return time.fromisoformat(value).isoformat(timespec='seconds')
    except ValueError:
        raise ValueError('เวลาออกบิลไม่ถูกต้อง') from None


TARGET_TYPES = ('', 'customer', 'family', 'location')


def target_key(target_type, target_value):
    if target_type == 'customer':
        return str(int(target_value))
    if target_type in ('family', 'location'):
        return normalize_text(target_value).lower()
    return ''


class PurchaseRates:
    def __init__(self, db):
        self.starts = defaultdict(list)
        self.rules = defaultdict(list)
        self.owners = {}
        for row in db.execute("""
            SELECT v.plate_key, v.plate, v.driver_name, v.note AS vehicle_note,
                   c.id, c.name, c.family, c.aliases, c.location, c.phone, c.note
            FROM vehicles v JOIN customers c ON c.id=v.customer_id
        """):
            self.owners[row['plate_key']] = dict(row)
        for rule in db.execute('SELECT * FROM purchase_rates ORDER BY starts_at'):
            tt = rule['target_type']
            tk = target_key(tt, rule['target_value']) if tt else ''
            scope = (tt, tk, rule['station_code'], rule['grade'])
            self.starts[scope].append(rule['starts_at'])
            self.rules[scope].append(rule)

    def owner_for(self, plate):
        key = plate_key(plate)
        return self.owners.get(key) if key else None

    def resolve(self, bill, grade, day, issued_at, plate=None):
        station, grade = station_code(bill), grade_code(grade)
        owner = self.owner_for(plate)
        tiers = []
        if owner:
            tiers.append(('customer', str(owner['id'])))
            if owner['family']:
                tiers.append(('family', normalize_text(owner['family']).lower()))
            if owner['location']:
                tiers.append(('location', normalize_text(owner['location']).lower()))
        tiers.append(('', ''))

        def scopes_for(tt, tk):
            if not grade:
                return (None, (tt, tk, station, ''), None, (tt, tk, '', ''))
            return ((tt, tk, station, grade), (tt, tk, station, ''), (tt, tk, '', grade), (tt, tk, '', ''))

        def at(moment):
            for tt, tk in tiers:
                winners = []
                for scope in scopes_for(tt, tk):
                    index = bisect_right(self.starts[scope], moment) - 1 if scope else -1
                    winners.append(self.rules[scope][index] if index >= 0 else None)
                both, by_station, by_grade, general = winners
                if not both and by_station and by_grade:
                    return None, 'ราคาเฉพาะสถานีกับเกรดทับกัน'
                winner = both or by_station or by_grade or general
                if winner:
                    return winner, ''
            return None, 'ยังไม่มีราคาที่มีผล'

        if issued_at:
            return at(issued_at)
        start, end = day + 'T00:00:00', day + 'T23:59:59'
        result = at(start)
        changes = {
            moment
            for tt, tk in tiers
            for scope in scopes_for(tt, tk) if scope
            for moment in self.starts[scope][bisect_right(self.starts[scope], start):bisect_right(self.starts[scope], end)]
        }
        if any(at(moment) != result for moment in changes):
            return None, 'รอเวลาออกบิล'
        return result
