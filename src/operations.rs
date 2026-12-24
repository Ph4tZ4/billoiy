use crate::error::{AppError, AppResult};
use crate::math::{
    amount, numeric_f64, numeric_val, profitability, round_money_val, value_to_display_string,
    HEADERS,
};
use crate::purchase::{
    grade_code_str, local_timestamp, normalize_bill, normalize_text, plate_key, TARGET_TYPES,
};
use crate::store::{search_args, EntryRow, FactoryRate, Store, SEARCH_SQL};
use chrono::{Local, NaiveDate};
use rusqlite::backup::Backup;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, TransactionBehavior};
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::Decimal;
use rust_xlsxwriter::{Color, Format, Workbook};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone)]
pub struct Operations {
    pub store: Store,
    pub folder: PathBuf,
}

impl Operations {
    pub fn new(store: Store) -> AppResult<Self> {
        {
            let db = store.connect()?;
            db.execute(
                "INSERT OR IGNORE INTO factory_rates(season,start,base,factor) VALUES('ค่าเริ่มต้น','0001-01-01',890,53.4)",
                [],
            )?;
        }
        let folder = store.path.parent().unwrap_or(Path::new(".")).join("backups");
        std::fs::create_dir_all(&folder)?;
        let ops = Self { store, folder };
        let today_prefix = format!("{}-", Local::now().format("%Y-%m-%d"));
        let has_today = std::fs::read_dir(&ops.folder)?
            .filter_map(|e| e.ok())
            .any(|e| {
                let n = e.file_name().to_string_lossy().into_owned();
                n.starts_with(&today_prefix) && n.ends_with(".sqlite3")
            });
        if !has_today {
            ops.backup("daily")?;
        }
        Ok(ops)
    }

    pub fn backup(&self, label: &str) -> AppResult<String> {
        std::fs::create_dir_all(&self.folder)?;
        let name = format!(
            "{}-{label}.sqlite3",
            Local::now().format("%Y-%m-%d-%H%M%S-%6f")
        );
        let src = self.store.connect()?;
        let mut dest = Connection::open(self.folder.join(&name))?;
        let bk = Backup::new(&src, &mut dest)?;
        bk.run_to_completion(100, Duration::from_millis(5), None)?;
        Ok(name)
    }

    pub fn backups(&self) -> AppResult<Vec<Value>> {
        let mut items: Vec<(String, u64)> = std::fs::read_dir(&self.folder)?
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.ends_with(".sqlite3") {
                    let size = e.metadata().ok().map(|m| m.len()).unwrap_or(0);
                    Some((name, size))
                } else {
                    None
                }
            })
            .collect();
        items.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(items
            .into_iter()
            .map(|(name, size)| json!({ "name": name, "size": size }))
            .collect())
    }

    pub fn backup_path(&self, name: &str) -> AppResult<PathBuf> {
        if Path::new(name).file_name().and_then(|s| s.to_str()) != Some(name) {
            return Err(AppError::bad_request("ไม่พบไฟล์สำรอง"));
        }
        let path = self.folder.join(name);
        if !path.is_file() {
            return Err(AppError::bad_request("ไม่พบไฟล์สำรอง"));
        }
        Ok(path)
    }

    pub fn restore(&self, name: &str) -> AppResult<()> {
        if Path::new(name).file_name().and_then(|s| s.to_str()) != Some(name) {
            return Err(AppError::bad_request("ชื่อไฟล์สำรองไม่ถูกต้อง"));
        }
        let path = self.folder.join(name);
        if !path.is_file() {
            return Err(AppError::bad_request("ไม่พบไฟล์สำรอง"));
        }
        {
            let src = Connection::open(&path)?;
            let check: String = src.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
            if check != "ok" {
                return Err(AppError::bad_request("ไฟล์สำรองเสียหาย"));
            }
            let has_entries: Option<String> = src
                .query_row(
                    "SELECT name FROM sqlite_master WHERE name='entries'",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            if has_entries.is_none() {
                return Err(AppError::bad_request("ไฟล์สำรองไม่ถูกต้อง"));
            }
            self.backup("before-restore")?;
            let mut dest = self.store.connect()?;
            let bk = Backup::new(&src, &mut dest)?;
            bk.run_to_completion(100, Duration::from_millis(5), None)?;
        }
        self.store.init_schema(false)?;
        let db = self.store.connect()?;
        db.execute(
            "INSERT OR IGNORE INTO factory_rates(season,start,base,factor) VALUES('ค่าเริ่มต้น','0001-01-01',890,53.4)",
            [],
        )?;
        Ok(())
    }

    pub fn rates(&self) -> AppResult<Vec<Value>> {
        let db = self.store.connect()?;
        let mut stmt = db.prepare(
            "SELECT id,season,start,base,factor FROM factory_rates ORDER BY start DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "season": r.get::<_, String>(1)?,
                "start": r.get::<_, String>(2)?,
                "base": r.get::<_, f64>(3)?,
                "factor": r.get::<_, f64>(4)?,
            }))
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn save_rate(&self, season: &str, start: &str, base: &Value, factor: &Value) -> AppResult<()> {
        NaiveDate::parse_from_str(start, "%Y-%m-%d")
            .map_err(|_| AppError::bad_request("วันที่ไม่ถูกต้อง"))?;
        let base_f = numeric_val(base)?.to_f64().unwrap_or(f64::NAN);
        let factor_f = numeric_val(factor)?.to_f64().unwrap_or(f64::NAN);
        if base_f < 0.0 || factor_f < 0.0 || season.trim().is_empty() || !base_f.is_finite() || !factor_f.is_finite() {
            return Err(AppError::bad_request("กรุณาตรวจชื่อฤดูและราคา"));
        }
        self.backup("before-rates")?;
        let db = self.store.connect()?;
        db.execute(
            "INSERT INTO factory_rates(season,start,base,factor) VALUES(?,?,?,?)
             ON CONFLICT(start) DO UPDATE SET season=excluded.season,base=excluded.base,factor=excluded.factor",
            params![season, start, base_f, factor_f],
        )?;
        let after = json!({ "season": season, "start": start, "base": base_f, "factor": factor_f });
        Store::audit(&db, None, "factory_rate", None, Some(&after))?;
        Ok(())
    }

    pub fn detail(&self, id: i64) -> AppResult<Value> {
        let db = self.store.connect()?;
        let row = db
            .query_row("SELECT * FROM entries WHERE id=?", [id], EntryRow::from_row)
            .optional()?;
        let Some(row) = row else {
            return Err(AppError::bad_request("ไม่พบรายการ"));
        };
        let history: Vec<Value> = {
            let mut stmt = db.prepare(
                "SELECT id,entry_id,action,before_data,after_data,created FROM history WHERE entry_id=? ORDER BY id DESC",
            )?;
            let iter = stmt.query_map([id], |r| {
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "entry_id": r.get::<_, Option<i64>>(1)?,
                    "action": r.get::<_, Option<String>>(2)?,
                    "before_data": r.get::<_, Option<String>>(3)?,
                    "after_data": r.get::<_, Option<String>>(4)?,
                    "created": r.get::<_, Option<String>>(5)?,
                }))
            })?;
            iter.collect::<Result<_, _>>()?
        };
        let owners = Store::owner_map(&db)?;
        let mut entry = Store::entry_view(&row, Store::factory_rate(&db, row.bill_date.as_deref()), Some(&owners));
        if let Some(pr_id) = row.purchase_rate_id {
            let rule: Option<Value> = db
                .query_row(
                    "SELECT id,target_type,target_value,station_code,grade,starts_at,price FROM purchase_rates WHERE id=?",
                    [pr_id],
                    |r| {
                        let tt: String = r.get(1)?;
                        let tv: String = r.get(2)?;
                        Ok(json!({
                            "id": r.get::<_, i64>(0)?,
                            "target_type": tt,
                            "target_value": tv,
                            "station_code": r.get::<_, String>(3)?,
                            "grade": r.get::<_, String>(4)?,
                            "starts_at": r.get::<_, String>(5)?,
                            "price": r.get::<_, f64>(6)?,
                        }))
                    },
                )
                .optional()?;
            if let Some(mut info) = rule {
                let tt = info["target_type"].as_str().unwrap_or("");
                let tv = info["target_value"].as_str().unwrap_or("");
                info["target_label"] = json!(Self::rate_target_label(&db, tt, tv)?);
                entry["purchase_rate"] = info;
            } else {
                entry["purchase_rate"] = Value::Null;
            }
        }
        Ok(json!({ "entry": entry, "history": history }))
    }

    fn rate_target_label(db: &Connection, target_type: &str, target_value: &str) -> AppResult<String> {
        if target_type == "customer" && !target_value.is_empty() {
            if let Ok(cid) = target_value.parse::<i64>() {
                let name: Option<String> = db
                    .query_row("SELECT name FROM customers WHERE id=?", [cid], |r| r.get(0))
                    .optional()?;
                return Ok(name.unwrap_or_else(|| format!("เจ้าของรถ #{target_value}")));
            }
        }
        Ok(target_value.to_string())
    }

    pub fn customers(&self) -> AppResult<Value> {
        let db = self.store.connect()?;
        let mut people: Vec<Value> = {
            let mut stmt = db.prepare(
                "SELECT id,name,family,aliases,location,phone,note,created FROM customers
                 ORDER BY CASE WHEN family='' THEN 1 ELSE 0 END, family, name",
            )?;
            let iter = stmt.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "family": r.get::<_, String>(2)?,
                    "aliases": r.get::<_, String>(3)?,
                    "location": r.get::<_, String>(4)?,
                    "phone": r.get::<_, String>(5)?,
                    "note": r.get::<_, String>(6)?,
                    "created": r.get::<_, Option<String>>(7)?,
                    "vehicles": [],
                }))
            })?;
            iter.collect::<Result<_, _>>()?
        };
        let mut idx_by_id: HashMap<i64, usize> = HashMap::new();
        for (i, p) in people.iter().enumerate() {
            if let Some(id) = p["id"].as_i64() {
                idx_by_id.insert(id, i);
            }
        }
        let mut registered: HashSet<String> = HashSet::new();
        {
            let mut stmt = db.prepare(
                "SELECT plate_key,plate,customer_id,driver_name,note,created FROM vehicles ORDER BY plate",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(2)?,
                    json!({
                        "plate_key": r.get::<_, String>(0)?,
                        "plate": r.get::<_, String>(1)?,
                        "customer_id": r.get::<_, i64>(2)?,
                        "driver_name": r.get::<_, String>(3)?,
                        "note": r.get::<_, String>(4)?,
                        "created": r.get::<_, Option<String>>(5)?,
                    }),
                ))
            })?;
            for row in rows {
                let (pk, cid, vjson) = row?;
                registered.insert(pk);
                if let Some(&idx) = idx_by_id.get(&cid) {
                    if let Some(arr) = people[idx]["vehicles"].as_array_mut() {
                        arr.push(vjson);
                    }
                }
            }
        }
        let families: BTreeSet<String> = people
            .iter()
            .filter_map(|p| p["family"].as_str().filter(|s| !s.is_empty()).map(String::from))
            .collect();
        let locations: BTreeSet<String> = people
            .iter()
            .filter_map(|p| p["location"].as_str().filter(|s| !s.is_empty()).map(String::from))
            .collect();
        let mut seen = HashSet::new();
        let mut unassigned = Vec::new();
        {
            let mut stmt = db.prepare(
                "SELECT DISTINCT TRIM(json_extract(data,'$[6]')) AS plate FROM entries
                 UNION SELECT DISTINCT TRIM(json_extract(data,'$[6]')) AS plate FROM bills
                 ORDER BY 1",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, Option<String>>(0))?;
            for row in rows {
                let Some(raw) = row? else { continue };
                let plate = normalize_text(&raw);
                let key = plate_key(&plate);
                if key.is_empty() || plate == "ไม่มีทะเบียน" || registered.contains(&key) || seen.contains(&key) {
                    continue;
                }
                seen.insert(key);
                unassigned.push(plate);
                if unassigned.len() >= 300 {
                    break;
                }
            }
        }
        Ok(json!({
            "customers": people,
            "families": families.into_iter().collect::<Vec<_>>(),
            "locations": locations.into_iter().collect::<Vec<_>>(),
            "unassigned_plates": unassigned,
        }))
    }

    pub fn save_customer(
        &self,
        customer_id: Option<i64>,
        name: &str,
        family: &str,
        aliases: &str,
        location: &str,
        phone: &str,
        note: &str,
    ) -> AppResult<Value> {
        let name = normalize_text(name);
        let family = normalize_text(family);
        let aliases = normalize_text(aliases);
        let location = normalize_text(location);
        let phone = normalize_text(phone);
        let note = normalize_text(note);
        if name.is_empty() || name.chars().count() > 120 {
            return Err(AppError::bad_request("กรุณาระบุชื่อเจ้าของรถ"));
        }
        if [&family, &aliases, &location, &phone, &note]
            .iter()
            .any(|v| v.chars().count() > 200)
        {
            return Err(AppError::bad_request("ข้อความยาวเกินกำหนด"));
        }
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let dup: Option<i64> = tx
            .query_row("SELECT id FROM customers WHERE LOWER(name)=LOWER(?)", [&name], |r| r.get(0))
            .optional()?;
        if let Some(did) = dup {
            if customer_id != Some(did) {
                return Err(AppError::bad_request("มีรายชื่อเจ้าของรถนี้อยู่แล้ว"));
            }
        }
        let mut updated = 0usize;
        let saved = if let Some(cid) = customer_id {
            let old = get_customer_json(&tx, cid)?
                .ok_or_else(|| AppError::bad_request("ไม่พบข้อมูลเจ้าของรถ"))?;
            tx.execute(
                "UPDATE customers SET name=?,family=?,aliases=?,location=?,phone=?,note=? WHERE id=?",
                params![name, family, aliases, location, phone, note, cid],
            )?;
            let after = get_customer_json(&tx, cid)?.unwrap();
            Store::audit(&tx, None, "customer", Some(&old), Some(&after))?;
            if old["family"].as_str() != Some(family.as_str())
                || old["location"].as_str() != Some(location.as_str())
            {
                updated = self.store.reconcile(&tx, "reprice", true, None)?;
            }
            after
        } else {
            tx.execute(
                "INSERT INTO customers(name,family,aliases,location,phone,note) VALUES(?,?,?,?,?,?)",
                params![name, family, aliases, location, phone, note],
            )?;
            let cid = tx.last_insert_rowid();
            let after = get_customer_json(&tx, cid)?.unwrap();
            Store::audit(&tx, None, "customer", None, Some(&after))?;
            after
        };
        tx.commit()?;
        Ok(json!({ "customer": saved, "updated": updated }))
    }

    pub fn delete_customer(&self, customer_id: i64) -> AppResult<Value> {
        self.backup("before-customer-delete")?;
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut old = get_customer_json(&tx, customer_id)?
            .ok_or_else(|| AppError::bad_request("ไม่พบข้อมูลเจ้าของรถ"))?;
        let vehicles: Vec<Value> = {
            let mut stmt = tx.prepare(
                "SELECT plate_key,plate,customer_id,driver_name,note,created FROM vehicles WHERE customer_id=?",
            )?;
            let iter = stmt.query_map([customer_id], |r| {
                Ok(json!({
                    "plate_key": r.get::<_, String>(0)?,
                    "plate": r.get::<_, String>(1)?,
                    "customer_id": r.get::<_, i64>(2)?,
                    "driver_name": r.get::<_, String>(3)?,
                    "note": r.get::<_, String>(4)?,
                    "created": r.get::<_, Option<String>>(5)?,
                }))
            })?;
            iter.collect::<Result<_, _>>()?
        };
        tx.execute("DELETE FROM vehicles WHERE customer_id=?", [customer_id])?;
        tx.execute(
            "DELETE FROM purchase_rates WHERE target_type='customer' AND target_value=?",
            [customer_id.to_string()],
        )?;
        tx.execute("DELETE FROM customers WHERE id=?", [customer_id])?;
        old["vehicles"] = json!(vehicles);
        Store::audit(&tx, None, "customer_delete", Some(&old), None)?;
        let updated = self.store.reconcile(&tx, "reprice", true, None)?;
        tx.commit()?;
        Ok(json!({ "updated": updated }))
    }

    pub fn save_vehicle(
        &self,
        plate: &str,
        customer_id: i64,
        driver_name: &str,
        note: &str,
        allow_reassign: bool,
    ) -> AppResult<Value> {
        let plate = normalize_text(plate);
        let key = plate_key(&plate);
        let driver_name = normalize_text(driver_name);
        let note = normalize_text(note);
        if key.is_empty() || plate.chars().count() > 80 || plate == "ไม่มีทะเบียน" {
            return Err(AppError::bad_request("กรุณาระบุทะเบียนรถให้ถูกต้อง"));
        }
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owner = get_customer_json(&tx, customer_id)?
            .ok_or_else(|| AppError::bad_request("ไม่พบรายชื่อเจ้าของรถที่เลือก"))?;
        let existing: Option<(i64, String, String, Value)> = tx
            .query_row(
                "SELECT v.plate_key,v.plate,v.customer_id,v.driver_name,v.note,v.created,c.name AS owner_name
                 FROM vehicles v JOIN customers c ON c.id=v.customer_id WHERE v.plate_key=?",
                [&key],
                |r| {
                    let cid: i64 = r.get(2)?;
                    let p: String = r.get(1)?;
                    let oname: String = r.get(6)?;
                    Ok((
                        cid,
                        p.clone(),
                        oname.clone(),
                        json!({
                            "plate_key": r.get::<_, String>(0)?,
                            "plate": p,
                            "customer_id": cid,
                            "driver_name": r.get::<_, String>(3)?,
                            "note": r.get::<_, String>(4)?,
                            "created": r.get::<_, Option<String>>(5)?,
                            "owner_name": oname,
                        }),
                    ))
                },
            )
            .optional()?;
        if let Some((ex_cid, ref ex_plate, ref ex_owner, _)) = existing {
            if ex_cid != customer_id && !allow_reassign {
                return Err(AppError::bad_request(format!(
                    "ทะเบียน {ex_plate} ผูกอยู่กับ {ex_owner} แล้ว"
                )));
            }
        }
        let before = existing.map(|(_, _, _, v)| v);
        tx.execute(
            "INSERT INTO vehicles(plate_key,plate,customer_id,driver_name,note) VALUES(?,?,?,?,?)
             ON CONFLICT(plate_key) DO UPDATE SET plate=excluded.plate,customer_id=excluded.customer_id,
                 driver_name=excluded.driver_name,note=excluded.note",
            params![key, plate, customer_id, driver_name, note],
        )?;
        let saved: Value = tx.query_row(
            "SELECT plate_key,plate,customer_id,driver_name,note,created FROM vehicles WHERE plate_key=?",
            [&key],
            |r| {
                Ok(json!({
                    "plate_key": r.get::<_, String>(0)?,
                    "plate": r.get::<_, String>(1)?,
                    "customer_id": r.get::<_, i64>(2)?,
                    "driver_name": r.get::<_, String>(3)?,
                    "note": r.get::<_, String>(4)?,
                    "created": r.get::<_, Option<String>>(5)?,
                }))
            },
        )?;
        let mut audited = saved.clone();
        audited["owner_name"] = owner["name"].clone();
        Store::audit(&tx, None, "vehicle", before.as_ref(), Some(&audited))?;
        let updated = self.store.reconcile(&tx, "reprice", true, None)?;
        tx.commit()?;
        Ok(json!({ "vehicle": saved, "updated": updated }))
    }

    pub fn delete_vehicle(&self, plate: &str) -> AppResult<Value> {
        let key = plate_key(plate);
        if key.is_empty() {
            return Err(AppError::bad_request("กรุณาระบุทะเบียนรถ"));
        }
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old: Option<Value> = tx
            .query_row(
                "SELECT plate_key,plate,customer_id,driver_name,note,created FROM vehicles WHERE plate_key=?",
                [&key],
                |r| {
                    Ok(json!({
                        "plate_key": r.get::<_, String>(0)?,
                        "plate": r.get::<_, String>(1)?,
                        "customer_id": r.get::<_, i64>(2)?,
                        "driver_name": r.get::<_, String>(3)?,
                        "note": r.get::<_, String>(4)?,
                        "created": r.get::<_, Option<String>>(5)?,
                    }))
                },
            )
            .optional()?;
        let Some(old) = old else {
            return Err(AppError::bad_request("ไม่พบทะเบียนรถนี้"));
        };
        tx.execute("DELETE FROM vehicles WHERE plate_key=?", [&key])?;
        Store::audit(&tx, None, "vehicle_delete", Some(&old), None)?;
        let updated = self.store.reconcile(&tx, "reprice", true, None)?;
        tx.commit()?;
        Ok(json!({ "updated": updated }))
    }

    pub fn purchase_rates(&self) -> AppResult<Value> {
        let db = self.store.connect()?;
        let customers: Vec<Value> = {
            let mut stmt = db.prepare("SELECT id,name,family,location FROM customers ORDER BY name")?;
            let iter = stmt.query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "family": r.get::<_, String>(2)?,
                    "location": r.get::<_, String>(3)?,
                }))
            })?;
            iter.collect::<Result<_, _>>()?
        };
        let names: HashMap<String, String> = customers
            .iter()
            .filter_map(|c| Some((c["id"].as_i64()?.to_string(), c["name"].as_str()?.to_string())))
            .collect();
        let rates: Vec<Value> = {
            let mut stmt = db.prepare(
                "SELECT id,target_type,target_value,station_code,grade,starts_at,price
                 FROM purchase_rates ORDER BY starts_at DESC,id DESC",
            )?;
            let iter = stmt.query_map([], |r| {
                let tt: String = r.get(1)?;
                let tv: String = r.get(2)?;
                let label = if tt == "customer" {
                    names.get(&tv).cloned().unwrap_or_else(|| tv.clone())
                } else {
                    tv.clone()
                };
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "target_type": tt,
                    "target_value": tv,
                    "station_code": r.get::<_, String>(3)?,
                    "grade": r.get::<_, String>(4)?,
                    "starts_at": r.get::<_, String>(5)?,
                    "price": r.get::<_, f64>(6)?,
                    "target_label": label,
                }))
            })?;
            iter.collect::<Result<_, _>>()?
        };
        let stations: Vec<Value> = {
            let mut stmt = db.prepare("SELECT code,name FROM stations ORDER BY name,code")?;
            let iter = stmt.query_map([], |r| {
                Ok(json!({ "code": r.get::<_, String>(0)?, "name": r.get::<_, String>(1)? }))
            })?;
            iter.collect::<Result<_, _>>()?
        };
        let families: BTreeSet<String> = customers
            .iter()
            .filter_map(|c| c["family"].as_str().filter(|s| !s.is_empty()).map(String::from))
            .collect();
        let locations: BTreeSet<String> = customers
            .iter()
            .filter_map(|c| c["location"].as_str().filter(|s| !s.is_empty()).map(String::from))
            .collect();
        Ok(json!({
            "rates": rates,
            "stations": stations,
            "customers": customers,
            "families": families.into_iter().collect::<Vec<_>>(),
            "locations": locations.into_iter().collect::<Vec<_>>(),
        }))
    }

    pub fn save_purchase_rate(
        &self,
        station: &str,
        grade: &str,
        starts_at: &str,
        price: &Value,
        target_type: &str,
        target_value: &str,
    ) -> AppResult<Value> {
        let station = station.trim().to_uppercase();
        let grade = grade_code_str(grade);
        let starts_at = local_timestamp(starts_at)?;
        let price_d = numeric_val(price)?;
        let price_f = price_d.to_f64().unwrap_or(f64::NAN);
        let target_type = target_type.trim();
        if !TARGET_TYPES.contains(&target_type) {
            return Err(AppError::bad_request("ประเภทกลุ่มเป้าหมายราคาไม่ถูกต้อง"));
        }
        if price_d <= Decimal::ZERO || !price_f.is_finite() || grade.chars().count() > 30 || station.chars().count() > 3 {
            return Err(AppError::bad_request("กรุณาตรวจราคา เกรด และรหัสสถานี"));
        }
        let tv = match target_type {
            "" => String::new(),
            "customer" => target_value
                .trim()
                .parse::<i64>()
                .map(|n| n.to_string())
                .map_err(|_| AppError::bad_request("กรุณาเลือกเจ้าของรถ"))?,
            _ => {
                let s = normalize_text(target_value);
                if s.is_empty() || s.chars().count() > 120 {
                    return Err(AppError::bad_request("กรุณาระบุชื่อครอบครัวหรือพื้นที่ให้ครบถ้วน"));
                }
                s
            }
        };

        self.backup("before-purchase-rate")?;
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if target_type == "customer" {
            let cid: i64 = tv.parse().unwrap();
            let exists: Option<i64> = tx
                .query_row("SELECT 1 FROM customers WHERE id=?", [cid], |r| r.get(0))
                .optional()?;
            if exists.is_none() {
                return Err(AppError::bad_request("ไม่พบรายชื่อเจ้าของรถที่เลือก"));
            }
        }
        let old: Option<(f64, Value)> = tx
            .query_row(
                "SELECT id,target_type,target_value,station_code,grade,starts_at,price
                 FROM purchase_rates WHERE target_type=? AND target_value=? AND station_code=? AND grade=? AND starts_at=?",
                params![target_type, tv, station, grade, starts_at],
                |r| {
                    let p: f64 = r.get(6)?;
                    Ok((
                        p,
                        json!({
                            "id": r.get::<_, i64>(0)?,
                            "target_type": r.get::<_, String>(1)?,
                            "target_value": r.get::<_, String>(2)?,
                            "station_code": r.get::<_, String>(3)?,
                            "grade": r.get::<_, String>(4)?,
                            "starts_at": r.get::<_, String>(5)?,
                            "price": p,
                        }),
                    ))
                },
            )
            .optional()?;
        if let Some((old_p, _)) = old {
            if old_p == price_f {
                tx.commit()?;
                return Ok(json!({ "updated": 0 }));
            }
        }
        tx.execute(
            "INSERT INTO purchase_rates(target_type,target_value,station_code,grade,starts_at,price) VALUES(?,?,?,?,?,?)
             ON CONFLICT(target_type,target_value,station_code,grade,starts_at) DO UPDATE SET price=excluded.price",
            params![target_type, tv, station, grade, starts_at, price_f],
        )?;
        let after = json!({
            "target_type": target_type,
            "target_value": tv,
            "station_code": station,
            "grade": grade,
            "starts_at": starts_at,
            "price": price_f,
        });
        Store::audit(&tx, None, "purchase_rate", old.as_ref().map(|(_, v)| v), Some(&after))?;
        let updated = self.store.reconcile(&tx, "reprice", true, None)?;
        tx.commit()?;
        Ok(json!({ "updated": updated }))
    }

    pub fn delete_purchase_rate(&self, rate_id: i64) -> AppResult<Value> {
        self.backup("before-purchase-rate-delete")?;
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old: Option<Value> = tx
            .query_row(
                "SELECT id,target_type,target_value,station_code,grade,starts_at,price FROM purchase_rates WHERE id=?",
                [rate_id],
                |r| {
                    Ok(json!({
                        "id": r.get::<_, i64>(0)?,
                        "target_type": r.get::<_, String>(1)?,
                        "target_value": r.get::<_, String>(2)?,
                        "station_code": r.get::<_, String>(3)?,
                        "grade": r.get::<_, String>(4)?,
                        "starts_at": r.get::<_, String>(5)?,
                        "price": r.get::<_, f64>(6)?,
                    }))
                },
            )
            .optional()?;
        let Some(old) = old else {
            return Err(AppError::bad_request("ไม่พบรายการราคานี้"));
        };
        tx.execute("DELETE FROM purchase_rates WHERE id=?", [rate_id])?;
        Store::audit(&tx, None, "purchase_rate_delete", Some(&old), None)?;
        let updated = self.store.reconcile(&tx, "reprice", true, None)?;
        tx.commit()?;
        Ok(json!({ "updated": updated }))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn change(
        &self,
        id: i64,
        price: Option<&Value>,
        brake: Option<&Value>,
        paid: Option<bool>,
        paid_date: Option<&str>,
        delete: bool,
        expected_amount: Option<&Value>,
        verified_amount: Option<&Value>,
        manual_price: Option<&Value>,
        manual_note: Option<&str>,
        clear_manual_price: bool,
    ) -> AppResult<()> {
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = tx
            .query_row("SELECT * FROM entries WHERE id=?", [id], EntryRow::from_row)
            .optional()?
            .ok_or_else(|| AppError::bad_request("ไม่พบรายการ"))?;
        let before_val = serde_json::to_value(&row)?;

        if delete {
            if row.paid != 0 {
                return Err(AppError::bad_request("บิลจ่ายแล้วต้องเก็บไว้ในประวัติ"));
            }
            Store::audit(&tx, Some(id), "delete", Some(&before_val), None)?;
            tx.execute("DELETE FROM entries WHERE id=?", [id])?;
            let remaining: Vec<i64> = {
                let mut stmt = tx.prepare("SELECT id FROM entries WHERE UPPER(TRIM(bill))=?")?;
                let iter = stmt.query_map([normalize_bill(&row.bill)], |r| r.get(0))?;
                iter.collect::<Result<_, _>>()?
            };
            if remaining.len() == 1 {
                self.store.reconcile(&tx, "recheck", false, Some(remaining[0]))?;
            }
            tx.commit()?;
            return Ok(());
        }

        let action: &str;
        if let Some(is_paid) = paid {
            action = "payment";
            let mut total: Option<f64> = None;
            let mut snapshot: Option<String> = None;
            let mut pdate_out: Option<String> = None;
            if is_paid {
                if row.paid != 0 && row.paid_amount.is_some() {
                    tx.commit()?;
                    return Ok(());
                }
                let pdate_raw = paid_date
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| AppError::bad_request("กรุณาเลือกวันที่จ่าย"))?;
                let pdate = NaiveDate::parse_from_str(pdate_raw, "%Y-%m-%d")
                    .map_err(|_| AppError::bad_request("วันที่จ่ายไม่ถูกต้อง"))?
                    .format("%Y-%m-%d")
                    .to_string();
                let data: Vec<Value> = serde_json::from_str(&row.data)?;
                if row.paid != 0 {
                    let va = verified_amount.ok_or_else(|| {
                        AppError::bad_request("กรุณาระบุยอดจ่ายจริงจากหลักฐานเดิม")
                    })?;
                    if is_empty_val(va) || numeric_val(va)? < Decimal::ZERO {
                        return Err(AppError::bad_request("กรุณาระบุยอดจ่ายจริงจากหลักฐานเดิม"));
                    }
                    let t = round_money_val(va)?;
                    total = Some(t);
                    snapshot = Some(serde_json::to_string(&json!({
                        "date": pdate, "amount": t, "source": "verified"
                    }))?);
                } else {
                    let t = Store::current_amount(row.workflow, &row.status, row.price, row.brake, &data)
                        .ok_or_else(|| AppError::bad_request("ต้องตรวจข้อมูลและตั้งราคาก่อนระบุว่าจ่ายแล้ว"))?;
                    if row.price <= 0.0 || row.status != "OK" {
                        return Err(AppError::bad_request("ต้องตรวจข้อมูลและตั้งราคาก่อนระบุว่าจ่ายแล้ว"));
                    }
                    if row.workflow != 0 {
                        let exp = expected_amount.filter(|v| !is_empty_val(v)).ok_or_else(|| {
                            AppError::bad_request("ยอดจ่ายเปลี่ยนแล้ว กรุณาเปิดรายละเอียดและตรวจยอดใหม่")
                        })?;
                        if numeric_val(exp)? != numeric_f64(t)? {
                            return Err(AppError::bad_request(
                                "ยอดจ่ายเปลี่ยนแล้ว กรุณาเปิดรายละเอียดและตรวจยอดใหม่",
                            ));
                        }
                    }
                    total = Some(t);
                    snapshot = Some(Store::payment_snapshot_json(
                        &data,
                        row.price,
                        row.brake,
                        row.purchase_rate_id,
                        &pdate,
                        t,
                        "recorded",
                    )?);
                }
                pdate_out = Some(pdate);
            }
            tx.execute(
                "UPDATE entries SET paid=?,paid_date=?,paid_amount=?,payment_snapshot=? WHERE id=?",
                params![if is_paid { 1 } else { 0 }, pdate_out, total, snapshot, id],
            )?;
        } else {
            action = "update";
            let brake_f = numeric_val(brake.unwrap_or(&Value::Null))?
                .to_f64()
                .unwrap_or(0.0);
            let has_manual = manual_price.map(|v| !is_empty_val(v)).unwrap_or(false);
            if row.workflow != 0 && (clear_manual_price || has_manual) {
                if row.paid != 0 {
                    return Err(AppError::bad_request("บิลจ่ายแล้วไม่สามารถแก้ราคาเฉพาะบิลได้"));
                }
                let (mp, note, rec_action) = if clear_manual_price {
                    (None, None, "reprice")
                } else {
                    let mp_f = numeric_val(manual_price.unwrap())?
                        .to_f64()
                        .unwrap_or(f64::NAN);
                    if mp_f <= 0.0 || !mp_f.is_finite() {
                        return Err(AppError::bad_request("ราคาเฉพาะบิลต้องมากกว่า 0"));
                    }
                    (Some(mp_f), Some(normalize_text(manual_note.unwrap_or(""))), "manual_price")
                };
                tx.execute(
                    "UPDATE entries SET brake=?,manual_price=?,manual_note=? WHERE id=?",
                    params![brake_f, mp, note, id],
                )?;
                let reconciled = self.store.reconcile(&tx, rec_action, false, Some(id))?;
                let after = tx.query_row("SELECT * FROM entries WHERE id=?", [id], EntryRow::from_row)?;
                let after_val = serde_json::to_value(&after)?;
                if reconciled == 0 && before_val != after_val {
                    Store::audit(&tx, Some(id), rec_action, Some(&before_val), Some(&after_val))?;
                }
                tx.commit()?;
                return Ok(());
            }
            let price_f = if row.workflow != 0 {
                row.price
            } else {
                numeric_val(price.unwrap_or(&Value::Null))?
                    .to_f64()
                    .unwrap_or(0.0)
            };
            if price_f < 0.0 {
                return Err(AppError::bad_request("ราคาต้องไม่ติดลบ"));
            }
            tx.execute(
                "UPDATE entries SET price=?,brake=? WHERE id=?",
                params![price_f, brake_f, id],
            )?;
        }

        let after = tx.query_row("SELECT * FROM entries WHERE id=?", [id], EntryRow::from_row)?;
        let after_val = serde_json::to_value(&after)?;
        Store::audit(&tx, Some(id), action, Some(&before_val), Some(&after_val))?;
        tx.commit()?;
        Ok(())
    }

    pub fn history(&self) -> AppResult<Vec<Value>> {
        let db = self.store.connect()?;
        let mut stmt = db.prepare(
            "SELECT id,entry_id,action,before_data,after_data,created FROM history ORDER BY id DESC LIMIT 500",
        )?;
        let iter = stmt.query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "entry_id": r.get::<_, Option<i64>>(1)?,
                "action": r.get::<_, Option<String>>(2)?,
                "before_data": r.get::<_, Option<String>>(3)?,
                "after_data": r.get::<_, Option<String>>(4)?,
                "created": r.get::<_, Option<String>>(5)?,
            }))
        })?;
        Ok(iter.collect::<Result<_, _>>()?)
    }

    pub fn undo_delete(&self, id: i64) -> AppResult<()> {
        let mut db = self.store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let before_str: Option<String> = tx
            .query_row(
                "SELECT before_data FROM history WHERE id=? AND action='delete'",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(before_str) = before_str else {
            return Err(AppError::bad_request("ไม่พบรายการที่ลบ"));
        };
        let row: EntryRow = serde_json::from_str(&before_str)?;
        let dup: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM entries WHERE UPPER(TRIM(bill))=?",
                [normalize_bill(&row.bill)],
                |r| r.get(0),
            )
            .optional()?;
        if dup.is_some() {
            return Err(AppError::bad_request("บิลนี้มีอยู่แล้ว คืนรายการซ้ำไม่ได้"));
        }
        tx.execute(
            "INSERT INTO entries(id,station,bill,data,price,brake,status,run,created,paid,paid_date,workflow,issued_at,purchase_rate_id,hold_reason,paid_amount,payment_snapshot,manual_price,manual_note,bill_date)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                row.id,
                row.station,
                row.bill,
                row.data,
                row.price,
                row.brake,
                row.status,
                row.run,
                row.created,
                row.paid,
                row.paid_date,
                row.workflow,
                row.issued_at,
                row.purchase_rate_id,
                row.hold_reason,
                row.paid_amount,
                row.payment_snapshot,
                row.manual_price,
                row.manual_note,
                row.bill_date,
            ],
        )
        .map_err(|_| AppError::bad_request("บิลนี้มีอยู่แล้ว คืนรายการซ้ำไม่ได้"))?;
        let val = serde_json::to_value(&row)?;
        Store::audit(&tx, Some(row.id), "restore_entry", None, Some(&val))?;
        self.store.reconcile(&tx, "recheck", false, Some(row.id))?;
        tx.commit()?;
        Ok(())
    }

    pub fn failed(&self) -> AppResult<Vec<Value>> {
        let db = self.store.connect()?;
        let mut stmt = db.prepare(
            "SELECT id,bill,reason,price,brake,resolved,created FROM failed_scans WHERE resolved=0 ORDER BY id DESC LIMIT 500",
        )?;
        let iter = stmt.query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "bill": r.get::<_, Option<String>>(1)?,
                "reason": r.get::<_, Option<String>>(2)?,
                "price": r.get::<_, Option<f64>>(3)?,
                "brake": r.get::<_, Option<f64>>(4)?,
                "resolved": r.get::<_, i64>(5)?,
                "created": r.get::<_, Option<String>>(6)?,
            }))
        })?;
        Ok(iter.collect::<Result<_, _>>()?)
    }

    pub fn fail(&self, bill: &str, reason: &str, brake: &Value) -> AppResult<()> {
        let b = numeric_val(brake)
            .ok()
            .and_then(|d| d.to_f64())
            .unwrap_or(0.0);
        let db = self.store.connect()?;
        db.execute(
            "INSERT INTO failed_scans(bill,reason,price,brake) VALUES(?,?,0,?)",
            params![bill.trim(), reason, b],
        )?;
        Ok(())
    }

    pub fn retry_failed(&self, id: i64) -> AppResult<Value> {
        let (bill, brake) = {
            let db = self.store.connect()?;
            db.query_row(
                "SELECT bill,brake FROM failed_scans WHERE id=?",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<f64>>(1)?.unwrap_or(0.0))),
            )
            .optional()?
            .ok_or_else(|| AppError::bad_request("ไม่พบรายการ"))?
        };
        self.store.scan(&bill, 0.0, brake, true)
    }

    pub fn filtered(&self, filters: &HashMap<String, String>) -> AppResult<Vec<Value>> {
        let get = |k: &str| filters.get(k).map(String::as_str).unwrap_or("");
        self.store
            .dashboard(get("station"), get("start"), get("end"), get("status"), get("grade"))?;
        let mut clauses: Vec<&str> = Vec::new();
        let mut args: Vec<String> = Vec::new();
        for (key, sql) in [
            ("station", crate::store::STATION_SQL),
            ("start", "bill_date>=?"),
            ("end", "bill_date<=?"),
            ("status", "status=?"),
            ("grade", "CAST(json_extract(data,'$[3]') AS TEXT)=?"),
        ] {
            let v = get(key);
            if !v.is_empty() {
                clauses.push(sql);
                args.push(v.to_string());
            }
        }
        let search = get("search");
        if !search.is_empty() {
            clauses.push(SEARCH_SQL);
            args.extend(search_args(search));
        }
        let where_sql = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };
        let db = self.store.connect()?;
        let owners = Store::owner_map(&db)?;
        let rows: Vec<EntryRow> = {
            let mut stmt = db.prepare(&format!("SELECT * FROM entries{where_sql} ORDER BY station,run"))?;
            let out = stmt
                .query_map(params_from_iter(args.iter()), EntryRow::from_row)?
                .collect::<Result<_, _>>()?;
            out
        };
        let rates = self.rates()?;
        Ok(rows
            .iter()
            .map(|r| {
                let day = r.bill_date.as_deref().unwrap_or("0001-01-01");
                let rate = rates
                    .iter()
                    .find(|x| x["start"].as_str().unwrap_or("") <= day)
                    .map(|x| FactoryRate {
                        base: x["base"].as_f64().unwrap_or(890.0),
                        factor: x["factor"].as_f64().unwrap_or(53.4),
                    })
                    .unwrap_or_default();
                Store::entry_view(r, rate, Some(&owners))
            })
            .collect())
    }

    pub fn bulk(
        &self,
        filters: &HashMap<String, String>,
        price: &Value,
        brake: &Value,
        commit: bool,
        signature: Option<&str>,
    ) -> AppResult<Value> {
        let rows: Vec<Value> = self
            .filtered(filters)?
            .into_iter()
            .filter(|r| r["workflow"].as_i64().unwrap_or(0) == 0 && r["paid"].as_i64().unwrap_or(0) == 0)
            .collect();
        let rates = self.rates()?;
        let price_f = numeric_val(price)?.to_f64().unwrap_or(f64::NAN);
        let brake_f = numeric_val(brake)?.to_f64().unwrap_or(f64::NAN);
        if price_f < 0.0 || !price_f.is_finite() || !brake_f.is_finite() {
            return Err(AppError::bad_request("ราคาต้องไม่ติดลบ"));
        }
        let fp_payload = json!({
            "brake": brake_f,
            "price": price_f,
            "rates": rates,
            "rows": rows.iter().map(|r| json!([r["id"], r["price"], r["brake"], r["data"], r["paid"]])).collect::<Vec<_>>(),
        });
        let fingerprint = hex::encode(Sha256::digest(serde_json::to_string(&fp_payload)?.as_bytes()));

        if commit {
            if signature != Some(fingerprint.as_str()) {
                return Err(AppError::bad_request("ข้อมูลเปลี่ยนแล้ว กรุณาดูตัวอย่างใหม่"));
            }
            self.backup("before-bulk")?;
            let mut db = self.store.connect()?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for r in &rows {
                let eid = r["id"].as_i64().unwrap();
                let saved = tx
                    .query_row(
                        "SELECT * FROM entries WHERE id=? AND workflow=0 AND paid=0",
                        [eid],
                        EntryRow::from_row,
                    )
                    .optional()?
                    .ok_or_else(|| AppError::bad_request("ข้อมูลเปลี่ยนแล้ว กรุณาดูตัวอย่างใหม่"))?;
                let saved_data: Value = serde_json::from_str(&saved.data)?;
                if saved.price != r["price"].as_f64().unwrap_or(0.0)
                    || saved.brake != r["brake"].as_f64().unwrap_or(0.0)
                    || saved_data != r["data"]
                {
                    return Err(AppError::bad_request("ข้อมูลเปลี่ยนแล้ว กรุณาดูตัวอย่างใหม่"));
                }
                let before_val = serde_json::to_value(&saved)?;
                tx.execute(
                    "UPDATE entries SET price=?,brake=? WHERE id=?",
                    params![price_f, brake_f, eid],
                )?;
                let mut after_val = before_val.clone();
                after_val["price"] = json!(price_f);
                after_val["brake"] = json!(brake_f);
                Store::audit(&tx, Some(eid), "bulk_update", Some(&before_val), Some(&after_val))?;
            }
            tx.commit()?;
        }

        let before: f64 = rows.iter().map(|r| r["amount"].as_f64().unwrap_or(0.0)).sum();
        let mut after_sum = 0.0;
        let profit_before: f64 = rows.iter().map(|r| r["profit"].as_f64().unwrap_or(0.0)).sum();
        let mut profit_after = 0.0;
        for r in &rows {
            let data = r["data"].as_array().cloned().unwrap_or_default();
            after_sum += amount(&data, price_f, brake_f).unwrap_or(0.0);
            let day = r["bill_date"].as_str().unwrap_or("0001-01-01");
            let rate = rates
                .iter()
                .find(|x| x["start"].as_str().unwrap_or("") <= day)
                .map(|x| FactoryRate {
                    base: x["base"].as_f64().unwrap_or(890.0),
                    factor: x["factor"].as_f64().unwrap_or(53.4),
                })
                .unwrap_or_default();
            let status = r["status"].as_str().unwrap_or("OK");
            if let Ok(pf) = profitability(&data, price_f, brake_f, status, rate.base, rate.factor) {
                profit_after += pf.profit.unwrap_or(0.0);
            }
        }
        Ok(json!({
            "count": rows.len(),
            "before": before,
            "after": after_sum,
            "profit_before": profit_before,
            "profit_after": profit_after,
            "signature": fingerprint,
        }))
    }

    pub fn build_excel_report(&self, filters: &HashMap<String, String>) -> AppResult<Vec<u8>> {
        let rows = self.filtered(filters)?;
        let mut wb = Workbook::new();
        let sheet = wb.add_worksheet();
        sheet
            .set_name("รายการรับอ้อย")
            .map_err(|e| AppError::internal(e.to_string()))?;
        sheet.set_freeze_panes(1, 2).ok();

        let mut headers: Vec<&str> = vec!["สถานี"];
        headers.extend(HEADERS);
        headers.extend([
            "ราคา",
            "เบรค",
            "เงินจ่าย",
            "ราคาโรงงาน",
            "เงินโรงงาน",
            "กำไร / ขาดทุน",
            "สถานะ",
            "การจ่ายเงิน",
            "วันที่จ่าย",
            "ยอดคำนวณล่าสุด",
            "ยอดจ่ายจริง",
            "ส่วนต่าง",
            "เวลาออกบิลจากบิลกระดาษ",
            "เหตุผลที่รอตรวจ",
            "เจ้าของรถ",
            "ครอบครัว / กลุ่ม",
            "พื้นที่",
            "คนขับ",
            "หมายเหตุราคา",
        ]);

        let header_fmt = Format::new()
            .set_bold()
            .set_font_color(Color::RGB(0x416B33))
            .set_background_color(Color::RGB(0xD5EFC2));
        let num_fmt = Format::new().set_num_format("#,##0.00");

        for (c, text) in headers.iter().enumerate() {
            sheet.set_column_width(c as u16, if c == 0 { 24.0 } else { 19.0 }).ok();
            sheet.write_string_with_format(0, c as u16, *text, &header_fmt).ok();
        }

        for (idx, r) in rows.iter().enumerate() {
            let row_i = (idx + 1) as u32;
            let pay_status = if r["payment_review"].as_bool().unwrap_or(false) {
                "รอยืนยันยอดเดิม"
            } else if r["paid"].as_i64().unwrap_or(0) != 0 {
                "จ่ายแล้ว"
            } else {
                "ยังไม่จ่าย"
            };
            let owner = &r["owner"];
            let data = r["data"].as_array().cloned().unwrap_or_default();
            let manual_note = r["manual_note"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    if !r["manual_price"].is_null() {
                        "ราคาเฉพาะบิล".to_string()
                    } else {
                        String::new()
                    }
                });

            let mut vals: Vec<Value> = vec![r["station"].clone()];
            for i in 0..9 {
                vals.push(data.get(i).cloned().unwrap_or(Value::Null));
            }
            vals.extend([
                r["price"].clone(),
                r["brake"].clone(),
                r["amount"].clone(),
                r["factory_price"].clone(),
                r["factory_money"].clone(),
                r["profit"].clone(),
                r["status"].clone(),
                Value::String(pay_status.to_string()),
                r["paid_date"].clone(),
                r["current_amount"].clone(),
                r["paid_amount"].clone(),
                r["difference"].clone(),
                r["issued_at"].clone(),
                r["hold_reason"].clone(),
                owner.get("name").cloned().unwrap_or(Value::String(String::new())),
                owner.get("family").cloned().unwrap_or(Value::String(String::new())),
                owner.get("location").cloned().unwrap_or(Value::String(String::new())),
                owner.get("driver_name").cloned().unwrap_or(Value::String(String::new())),
                Value::String(manual_note),
            ]);

            for (c, v) in vals.iter().enumerate() {
                match v {
                    Value::Null => {}
                    Value::Number(n) => {
                        if let Some(f) = n.as_f64() {
                            sheet.write_number_with_format(row_i, c as u16, f, &num_fmt).ok();
                        }
                    }
                    Value::String(s) => {
                        sheet.write_string(row_i, c as u16, s).ok();
                    }
                    other => {
                        sheet.write_string(row_i, c as u16, &other.to_string()).ok();
                    }
                }
            }
        }
        sheet
            .autofilter(0, 0, rows.len() as u32, (headers.len() - 1) as u16)
            .ok();

        let summary = wb.add_worksheet();
        summary.set_name("สรุป").ok();
        summary.set_column_width(0, 28.0).ok();
        summary.set_column_width(1, 60.0).ok();

        let total_weight: f64 = rows.iter().map(|r| r["weight"].as_f64().unwrap_or(0.0)).sum();
        let total_money: f64 = (rows.iter().map(|r| r["amount"].as_f64().unwrap_or(0.0)).sum::<f64>() * 100.0).round() / 100.0;
        let total_profit: f64 = (rows.iter().map(|r| r["profit"].as_f64().unwrap_or(0.0)).sum::<f64>() * 100.0).round() / 100.0;
        let unpriced: usize = rows
            .iter()
            .filter(|r| {
                r["status"].as_str() == Some("รอตรวจราคา")
                    || (r["workflow"].as_i64().unwrap_or(0) == 0 && r["price"].as_f64().unwrap_or(0.0) <= 0.0)
            })
            .count();
        let paid_money: f64 = (rows.iter().map(|r| r["paid_amount"].as_f64().unwrap_or(0.0)).sum::<f64>() * 100.0).round() / 100.0;
        let unpaid_money: f64 = (rows
            .iter()
            .filter(|r| {
                r["paid"].as_i64().unwrap_or(0) == 0
                    && r["price"].as_f64().unwrap_or(0.0) > 0.0
                    && r["status"].as_str() == Some("OK")
            })
            .map(|r| r["amount"].as_f64().unwrap_or(0.0))
            .sum::<f64>()
            * 100.0)
            .round()
            / 100.0;
        let paid_latest: f64 = (rows
            .iter()
            .filter(|r| r["paid"].as_i64().unwrap_or(0) != 0)
            .map(|r| r["current_amount"].as_f64().unwrap_or(0.0))
            .sum::<f64>()
            * 100.0)
            .round()
            / 100.0;
        let diff_sum: f64 = (rows.iter().map(|r| r["difference"].as_f64().unwrap_or(0.0)).sum::<f64>() * 100.0).round() / 100.0;
        let pay_rev: usize = rows
            .iter()
            .filter(|r| r["payment_review"].as_bool().unwrap_or(false))
            .count();

        let summary_rows: Vec<(&str, Value)> = vec![
            ("รายการ", json!("ค่า")),
            ("ตัวกรอง", json!(serde_json::to_string(filters)?)),
            ("จำนวนบิล", json!(rows.len())),
            ("น้ำหนัก", json!(total_weight)),
            ("เงินจ่าย", json!(total_money)),
            ("กำไร / ขาดทุน", json!(total_profit)),
            ("บิลรอตั้งราคา", json!(unpriced)),
            ("ยอดที่จ่ายจริง", json!(paid_money)),
            ("ยอดค้างจ่าย", json!(unpaid_money)),
            ("ยอดคำนวณล่าสุดของบิลจ่ายแล้ว", json!(paid_latest)),
            ("ส่วนต่างหลังจ่าย", json!(diff_sum)),
            ("บิลรอยืนยันยอดเดิม", json!(pay_rev)),
        ];
        for (i, (k, v)) in summary_rows.into_iter().enumerate() {
            summary.write_string(i as u32, 0, k).ok();
            match v {
                Value::Number(n) => {
                    if let Some(f) = n.as_f64() {
                        summary.write_number(i as u32, 1, f).ok();
                    }
                }
                Value::String(s) => {
                    summary.write_string(i as u32, 1, &s).ok();
                }
                _ => {}
            }
        }
        wb.save_to_buffer()
            .map_err(|e| AppError::internal(e.to_string()))
    }

    pub fn build_csv_export(&self, station: &str) -> AppResult<Vec<u8>> {
        let mut filters = HashMap::new();
        if !station.is_empty() {
            filters.insert("station".to_string(), station.to_string());
        }
        let rows = self.filtered(&filters)?;
        let mut out = String::from("\u{feff}");
        let mut header: Vec<&str> = vec!["สถานี"];
        header.extend(HEADERS);
        header.extend([
            "ราคา",
            "เบรค",
            "เงินจ่าย",
            "สถานะ",
            "ยอดคำนวณล่าสุด",
            "ยอดจ่ายจริง",
            "ส่วนต่าง",
            "เจ้าของรถ",
            "ครอบครัว / กลุ่ม",
            "พื้นที่",
            "คนขับ",
            "หมายเหตุราคา",
        ]);
        out.push_str(&csv_line(&header.iter().map(|s| s.to_string()).collect::<Vec<_>>()));
        for r in &rows {
            let owner = &r["owner"];
            let data = r["data"].as_array().cloned().unwrap_or_default();
            let manual_note = r["manual_note"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(|| {
                    if !r["manual_price"].is_null() {
                        "ราคาเฉพาะบิล".to_string()
                    } else {
                        String::new()
                    }
                });
            let mut cells: Vec<Value> = vec![r["station"].clone()];
            for i in 0..9 {
                cells.push(data.get(i).cloned().unwrap_or(Value::Null));
            }
            cells.extend([
                r["price"].clone(),
                r["brake"].clone(),
                r["amount"].clone(),
                r["status"].clone(),
                r["current_amount"].clone(),
                r["paid_amount"].clone(),
                r["difference"].clone(),
                owner.get("name").cloned().unwrap_or(Value::String(String::new())),
                owner.get("family").cloned().unwrap_or(Value::String(String::new())),
                owner.get("location").cloned().unwrap_or(Value::String(String::new())),
                owner.get("driver_name").cloned().unwrap_or(Value::String(String::new())),
                Value::String(manual_note),
            ]);
            let strs: Vec<String> = cells
                .iter()
                .map(|v| {
                    let s = value_to_display_string(v);
                    if matches!(v, Value::String(_)) && s.starts_with(['=', '+', '-', '@']) {
                        format!("'{s}")
                    } else {
                        s
                    }
                })
                .collect();
            out.push_str(&csv_line(&strs));
        }
        Ok(out.into_bytes())
    }
}

fn csv_line(fields: &[String]) -> String {
    let escaped: Vec<String> = fields
        .iter()
        .map(|f| {
            if f.contains([',', '"', '\n', '\r']) {
                format!("\"{}\"", f.replace('"', "\"\""))
            } else {
                f.clone()
            }
        })
        .collect();
    format!("{}\r\n", escaped.join(","))
}

fn is_empty_val(v: &Value) -> bool {
    matches!(v, Value::Null) || matches!(v, Value::String(s) if s.is_empty())
}

fn get_customer_json(db: &Connection, id: i64) -> AppResult<Option<Value>> {
    Ok(db
        .query_row(
            "SELECT id,name,family,aliases,location,phone,note,created FROM customers WHERE id=?",
            [id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "family": r.get::<_, String>(2)?,
                    "aliases": r.get::<_, String>(3)?,
                    "location": r.get::<_, String>(4)?,
                    "phone": r.get::<_, String>(5)?,
                    "note": r.get::<_, String>(6)?,
                    "created": r.get::<_, Option<String>>(7)?,
                }))
            },
        )
        .optional()?)
}
