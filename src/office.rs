use crate::error::{AppError, AppResult};
use crate::math::{value_to_display_string, HEADERS, MAP};
use crate::operations::Operations;
use crate::purchase::{local_timestamp, normalize_bill, station_code};
use crate::store::{cell_to_json, is_valid_bill, Store};
use calamine::{open_workbook_auto, Reader};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;
use uuid::Uuid;

const PAGE_SIZE: usize = 25;

fn header_matches(header: &[Value]) -> bool {
    if header.len() < 14 {
        return false;
    }
    const CHECKS: [(usize, &[&str]); 8] = [
        (2, &["เลขที่บิลรับอ้อย", "เลขบิล"]),
        (4, &["จุดรับซื้อ", "สถานี"]),
        (5, &["วันที่", "วันที่ออกบิล"]),
        (6, &["เกรดอ้อย", "เกรด"]),
        (9, &["น้ำหนักอ้อยสุทธิ", "น้ำหนักสุทธิ", "สุทธิ"]),
        (10, &["ccs"]),
        (12, &["ราคาน้ำมันรวม", "ค่าน้ำมันรวม", "น้ำมัน"]),
        (13, &["จำนวนน้ำมัน(ลิตร)", "จำนวนน้ำมันลิตร", "ลิตร"]),
    ];
    CHECKS.iter().all(|(idx, names)| {
        let cell: String = value_to_display_string(&header[*idx])
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .to_lowercase();
        names.iter().any(|n| *n == cell)
    })
}

pub fn change_fields(before: &(String, String), after: &(String, String)) -> Vec<Value> {
    if before == after {
        return Vec::new();
    }
    let prev: Vec<Value> = serde_json::from_str(&before.1).unwrap_or_default();
    let latest: Vec<Value> = serde_json::from_str(&after.1).unwrap_or_default();
    let mut diffs = Vec::new();
    if before.0 != after.0 {
        diffs.push(json!({ "field": "สถานี", "before": before.0, "after": after.0 }));
    }
    for (i, label) in HEADERS.iter().enumerate() {
        let old = prev.get(i).cloned().unwrap_or(Value::Null);
        let new = latest.get(i).cloned().unwrap_or(Value::Null);
        if old != new {
            diffs.push(json!({ "field": label, "before": old, "after": new }));
        }
    }
    diffs
}

pub fn read_bills(path: &Path) -> AppResult<(BTreeMap<String, (String, String)>, usize)> {
    let mut book = open_workbook_auto(path)
        .map_err(|_| AppError::bad_request("อ่านไฟล์ Excel ไม่ได้ กรุณาเลือกไฟล์ .xlsx จากสำนักงาน"))?;
    let names = book.sheet_names().to_vec();
    let has_db = names.iter().any(|n| n == "DataBase");
    let candidates: Vec<String> = if has_db {
        vec!["DataBase".to_string()]
    } else {
        names
    };

    let mut chosen: Option<(String, usize)> = None;
    for name in &candidates {
        let Ok(range) = book.worksheet_range(name) else { continue };
        for first in [0usize, 1usize] {
            if let Some(row) = range.rows().nth(first) {
                let vals: Vec<Value> = row.iter().take(14).map(cell_to_json).collect();
                if header_matches(&vals) {
                    chosen = Some((name.clone(), first + 1));
                    break;
                }
            }
        }
        if chosen.is_some() {
            break;
        }
    }
    let Some((sheet_name, skip_rows)) = chosen else {
        return Err(AppError::bad_request(if has_db {
            "หัวคอลัมน์ชีต DataBase ไม่ตรงกับไฟล์สำนักงาน"
        } else {
            "ไม่พบชีตที่มีหัวคอลัมน์ตรงกับไฟล์สำนักงาน"
        }));
    };

    let range = book
        .worksheet_range(&sheet_name)
        .map_err(|_| AppError::bad_request("อ่านข้อมูลในชีต DataBase ไม่ได้"))?;
    let mut bills: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut duplicates = 0usize;

    for (offset, row) in range.rows().skip(skip_rows).enumerate() {
        let row_num = skip_rows + offset + 1;
        let get = |idx: usize| row.get(idx).map(cell_to_json).unwrap_or(Value::Null);
        let bill = normalize_bill(&value_to_display_string(&get(2)));
        let empty_row = bill.is_empty()
            && [3usize, 4, 5, 6, 11].iter().all(|&i| {
                matches!(get(i), Value::Null)
                    || matches!(get(i), Value::String(ref s) if s.is_empty())
            });
        if empty_row {
            continue;
        }
        if !is_valid_bill(&bill) {
            return Err(AppError::bad_request(format!("เลขบิลไม่ถูกต้องที่แถว {row_num}")));
        }
        let code = station_code(&bill);
        let station = if code == "000" {
            "รวมโรงงาน".to_string()
        } else {
            value_to_display_string(&get(4)).trim().to_string()
        };
        if station.is_empty() {
            return Err(AppError::bad_request(format!(
                "ขาดชื่อสถานีที่แถว {row_num} ({bill})"
            )));
        }
        let mut data: Vec<Value> = MAP.iter().map(|&idx| get(idx)).collect();
        data[1] = Value::String(bill.clone());
        let record = (station, serde_json::to_string(&data)?);
        if let Some(old) = bills.get(&bill) {
            if !change_fields(old, &record).is_empty() {
                return Err(AppError::bad_request(format!(
                    "เลขบิล {bill} ซ้ำและข้อมูลขัดกันที่แถว {row_num}"
                )));
            }
            duplicates += 1;
            continue;
        }
        bills.insert(bill, record);
    }

    if bills.is_empty() {
        return Err(AppError::bad_request("ไม่พบข้อมูลบิลที่นำเข้าได้"));
    }
    Ok((bills, duplicates))
}

pub fn file_hash(path: &Path) -> AppResult<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

struct Draft {
    created: Instant,
    baseline: Option<String>,
    sha256: String,
    bills: BTreeMap<String, (String, String)>,
    missing: BTreeMap<String, (String, String)>,
    added: Vec<String>,
    changed: Vec<String>,
    missing_keys: Vec<String>,
    fields: HashMap<String, Vec<Value>>,
    summary: Value,
}

#[derive(Clone)]
pub struct OfficeImports {
    store: Store,
    operations: Operations,
    drafts: Arc<Mutex<VecDeque<(String, Draft)>>>,
}

impl OfficeImports {
    pub fn new(store: Store, operations: Operations) -> Self {
        Self {
            store,
            operations,
            drafts: Arc::new(Mutex::new(VecDeque::new())),
        }
    }

    pub fn clear_drafts(&self) {
        if let Ok(mut d) = self.drafts.lock() {
            d.clear();
        }
    }

    fn current(db: &Connection) -> AppResult<Option<(String, String, String)>> {
        Ok(db
            .query_row(
                "SELECT revision,name,sent_at FROM office_imports ORDER BY id DESC LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?)
    }

    fn existing(db: &Connection, sha256: &str) -> AppResult<Option<Value>> {
        let row: Option<String> = db
            .query_row(
                "SELECT summary FROM office_imports WHERE sha256=?",
                [sha256],
                |r| r.get(0),
            )
            .optional()?;
        match row {
            Some(s) => {
                let mut val: Value = serde_json::from_str(&s)?;
                val["already_imported"] = json!(true);
                Ok(Some(val))
            }
            None => Ok(None),
        }
    }

    fn source_identity(db: &Connection, current: &Option<(String, String, String)>) -> AppResult<Option<String>> {
        if let Some((rev, _, _)) = current {
            return Ok(Some(rev.clone()));
        }
        Ok(db
            .query_row(
                "SELECT value FROM metadata WHERE key='legacy_import_revision'",
                [],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn preview(&self, path: &Path, name: &str, sent_at: &str) -> AppResult<Value> {
        let sent_at = local_timestamp(sent_at)?;
        let sha256 = file_hash(path)?;

        let (current, previous, missing_before, baseline) = {
            let db = self.store.connect()?;
            if let Some(ex) = Self::existing(&db, &sha256)? {
                return Ok(ex);
            }
            let current = Self::current(&db)?;
            if let Some((_, _, ref last_sent)) = current {
                if sent_at < *last_sent {
                    return Err(AppError::conflict("ไฟล์นี้มีวันเวลาส่งเก่ากว่ารอบล่าสุด"));
                }
            }
            let mut prev: BTreeMap<String, (String, String)> = BTreeMap::new();
            {
                let mut stmt = db.prepare("SELECT bill,station,data FROM bills ORDER BY bill")?;
                let rows = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })?;
                for r in rows {
                    let (b, st, d) = r?;
                    prev.insert(normalize_bill(&b), (st, d));
                }
            }
            let missing_before: HashSet<String> = {
                let mut stmt = db.prepare("SELECT bill FROM office_missing")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<_, _>>()?
            };
            let baseline = Self::source_identity(&db, &current)?;
            (current, prev, missing_before, baseline)
        };

        let (bills, duplicates) = read_bills(path)?;
        let mut missing: BTreeMap<String, (String, String)> = BTreeMap::new();
        for (bill, rec) in &previous {
            if !bills.contains_key(bill) {
                missing.insert(bill.clone(), rec.clone());
            }
        }
        let missing_keys: Vec<String> = missing.keys().cloned().collect();
        let mut added = Vec::new();
        let mut changed = Vec::new();
        let mut fields = HashMap::new();
        for (bill, rec) in &bills {
            match previous.get(bill) {
                None => added.push(bill.clone()),
                Some(old) => {
                    let diff = change_fields(old, rec);
                    if !diff.is_empty() {
                        changed.push(bill.clone());
                        fields.insert(bill.clone(), diff);
                    }
                }
            }
        }
        let returned = added.iter().filter(|b| missing_before.contains(*b)).count();
        let prev_json = current.map(|(rev, nm, st)| {
            json!({ "revision": rev, "name": nm, "sent_at": st })
        });
        let summary = json!({
            "name": name,
            "sent_at": sent_at,
            "bills": bills.len(),
            "duplicates": duplicates,
            "previous": prev_json,
            "counts": {
                "added": added.len(),
                "changed": changed.len(),
                "missing": missing_keys.len(),
            },
            "returned": returned,
        });

        let token = Uuid::new_v4().simple().to_string();
        let draft = Draft {
            created: Instant::now(),
            baseline,
            sha256,
            bills,
            missing,
            added,
            changed,
            missing_keys,
            fields,
            summary: summary.clone(),
        };
        {
            let mut guard = self.drafts.lock().map_err(|_| AppError::internal("lock poisoned"))?;
            guard.push_back((token.clone(), draft));
            while guard.len() > 3 {
                guard.pop_front();
            }
        }

        let details = self.details(&token, "added", 1)?;
        let mut out = summary;
        out["token"] = json!(token);
        if let Some(obj) = details.as_object() {
            for (k, v) in obj {
                out[k] = v.clone();
            }
        }
        Ok(out)
    }

    pub fn details(&self, token: &str, kind: &str, page: usize) -> AppResult<Value> {
        if page < 1 {
            return Err(AppError::bad_request("รูปแบบรายการผลต่างไม่ถูกต้อง"));
        }
        let mut guard = self.drafts.lock().map_err(|_| AppError::internal("lock poisoned"))?;
        let pos = guard.iter().position(|(t, _)| t == token);
        let Some(idx) = pos else {
            return Err(AppError::conflict("หมดเวลาตรวจไฟล์ กรุณาเปิดผลต่างใหม่"));
        };
        if guard[idx].1.created.elapsed().as_secs() > 1800 {
            guard.remove(idx);
            return Err(AppError::conflict("หมดเวลาตรวจไฟล์ กรุณาเปิดผลต่างใหม่"));
        }
        let draft = &guard[idx].1;
        let list = match kind {
            "added" => &draft.added,
            "changed" => &draft.changed,
            "missing" => &draft.missing_keys,
            _ => return Err(AppError::bad_request("รูปแบบรายการผลต่างไม่ถูกต้อง")),
        };
        let source = if kind == "missing" { &draft.missing } else { &draft.bills };
        let start = (page - 1) * PAGE_SIZE;
        let items: Vec<Value> = list
            .iter()
            .skip(start)
            .take(PAGE_SIZE)
            .map(|bill| {
                let st = source.get(bill).map(|r| r.0.as_str()).unwrap_or("");
                let flds = draft.fields.get(bill).cloned().unwrap_or_default();
                json!({ "bill": bill, "station": st, "fields": flds })
            })
            .collect();
        let pages = ((list.len() + PAGE_SIZE - 1) / PAGE_SIZE).max(1);
        Ok(json!({ "items": items, "kind": kind, "page": page, "pages": pages }))
    }

    pub fn commit(&self, token: &str) -> AppResult<Value> {
        let (sha256, baseline, bills, missing, summary) = {
            let mut guard = self.drafts.lock().map_err(|_| AppError::internal("lock poisoned"))?;
            let pos = guard.iter().position(|(t, _)| t == token);
            let Some(idx) = pos else {
                return Err(AppError::conflict("หมดเวลาตรวจไฟล์ กรุณาเปิดผลต่างใหม่"));
            };
            if guard[idx].1.created.elapsed().as_secs() > 1800 {
                guard.remove(idx);
                return Err(AppError::conflict("หมดเวลาตรวจไฟล์ กรุณาเปิดผลต่างใหม่"));
            }
            let d = &guard[idx].1;
            (
                d.sha256.clone(),
                d.baseline.clone(),
                d.bills.clone(),
                d.missing.clone(),
                d.summary.clone(),
            )
        };

        {
            let db = self.store.connect()?;
            if let Some(ex) = Self::existing(&db, &sha256)? {
                return Ok(ex);
            }
        }
        self.operations.backup("before-office-import")?;

        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(ex) = Self::existing(&tx, &sha256)? {
            tx.commit()?;
            return Ok(ex);
        }
        let current = Self::current(&tx)?;
        if Self::source_identity(&tx, &current)? != baseline {
            return Err(AppError::conflict("มีการยืนยันไฟล์รอบอื่นแล้ว กรุณาตรวจผลต่างใหม่"));
        }

        tx.execute("DELETE FROM bills", [])?;
        tx.execute("DELETE FROM stations", [])?;
        {
            let mut ins_bill = tx.prepare("INSERT INTO bills VALUES(?,?,?)")?;
            let mut ins_st = tx.prepare("INSERT OR IGNORE INTO stations VALUES(?,?)")?;
            for (bill, (st, data)) in &bills {
                ins_bill.execute(params![bill, st, data])?;
                ins_st.execute(params![station_code(bill), st])?;
            }
        }
        {
            let mut ins_miss = tx.prepare(
                "INSERT INTO office_missing VALUES(?,?,?,?)
                 ON CONFLICT(bill) DO UPDATE SET station=excluded.station,data=excluded.data,revision=excluded.revision",
            )?;
            for (bill, (st, data)) in &missing {
                ins_miss.execute(params![bill, st, data, token])?;
            }
        }
        tx.execute("DELETE FROM office_missing WHERE bill IN (SELECT bill FROM bills)", [])?;
        let name = summary["name"].as_str().unwrap_or("").to_string();
        let sent_at = summary["sent_at"].as_str().unwrap_or("").to_string();
        tx.execute("INSERT OR REPLACE INTO metadata VALUES('source',?)", [&name])?;
        let updated = self.store.reconcile(&tx, "office_update", true, None)?;
        let mut result = summary;
        result["updated"] = json!(updated);
        let result_str = serde_json::to_string(&result)?;
        tx.execute(
            "INSERT INTO office_imports(revision,sha256,name,sent_at,summary) VALUES(?,?,?,?,?)",
            params![token, sha256, name, sent_at, result_str],
        )?;
        Store::audit(&tx, None, "import", None, Some(&result))?;
        tx.commit()?;
        Ok(result)
    }
}
