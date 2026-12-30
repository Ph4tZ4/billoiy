use crate::error::{AppError, AppResult};
use crate::math::{
    amount, bill_date, factory_revenue, numeric_f64, numeric_val, payout, profitability,
    round_money_dec, run_number, value_to_display_string, MAP,
};
use crate::purchase::{
    normalize_bill, paper_time, plate_key, OwnerInfo, PurchaseRateRule, PurchaseRates,
};
use calamine::{open_workbook_auto, Data, Reader};
use chrono::{Local, NaiveDate};
use regex::Regex;
use rusqlite::backup::Backup;
use rusqlite::functions::FunctionFlags;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, TransactionBehavior};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;
use uuid::Uuid;

pub const SEARCH_SQL: &str = "(instr(LOWER(bill),LOWER(?))>0 OR instr(LOWER(COALESCE(json_extract(data,'$[6]'),'')),LOWER(?))>0 OR EXISTS(
    SELECT 1 FROM vehicles v JOIN customers c ON c.id=v.customer_id
    WHERE v.plate_key=plate_key(json_extract(entries.data,'$[6]'))
      AND (instr(LOWER(c.name),LOWER(?))>0 OR instr(LOWER(c.family),LOWER(?))>0 OR instr(LOWER(c.aliases),LOWER(?))>0
           OR instr(LOWER(c.location),LOWER(?))>0 OR instr(LOWER(v.driver_name),LOWER(?))>0 OR instr(LOWER(v.plate),LOWER(?))>0)
))";

pub fn search_args(query: &str) -> Vec<String> {
    vec![query.to_string(); 8]
}

pub fn cell_to_json(cell: &Data) -> Value {
    match cell {
        Data::Empty | Data::Error(_) => Value::Null,
        Data::Int(i) => Value::from(*i),
        Data::Float(f) => {
            if f.is_finite() && f.fract() == 0.0 && *f >= (i64::MIN as f64) && *f <= (i64::MAX as f64)
            {
                Value::from(*f as i64)
            } else {
                serde_json::Number::from_f64(*f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
        }
        Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s) => Value::String(s.clone()),
        Data::Bool(b) => Value::Bool(*b),
        Data::DateTime(dt) => dt
            .as_datetime()
            .map(|d| Value::String(d.format("%Y-%m-%d").to_string()))
            .unwrap_or(Value::Null),
    }
}

/// One bound value holding one or more station names or leading station codes, separated by newlines.
pub const STATION_SQL: &str =
    "EXISTS(SELECT 1 FROM (SELECT char(10)||?||char(10) picked) WHERE instr(picked,char(10)||station||char(10))>0 OR (station GLOB '[0-9]*' AND instr(picked,char(10)||substr(station,1,instr(station||' ',' ')-1)||char(10))>0))";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntryRow {
    pub id: i64,
    pub station: String,
    pub bill: String,
    pub data: String,
    pub price: f64,
    pub brake: f64,
    pub status: String,
    pub run: i64,
    pub created: Option<String>,
    pub paid: i64,
    pub paid_date: Option<String>,
    pub workflow: i64,
    pub issued_at: Option<String>,
    pub purchase_rate_id: Option<i64>,
    pub hold_reason: Option<String>,
    pub paid_amount: Option<f64>,
    pub payment_snapshot: Option<String>,
    pub manual_price: Option<f64>,
    pub manual_note: Option<String>,
    pub bill_date: Option<String>,
}

impl EntryRow {
    pub fn from_row(r: &Row) -> rusqlite::Result<Self> {
        Ok(Self {
            id: r.get("id")?,
            station: r.get("station")?,
            bill: r.get("bill")?,
            data: r.get("data")?,
            price: r.get("price")?,
            brake: r.get("brake")?,
            status: r.get("status")?,
            run: r.get("run")?,
            created: r.get("created")?,
            paid: r.get("paid")?,
            paid_date: r.get("paid_date")?,
            workflow: r.get("workflow")?,
            issued_at: r.get("issued_at")?,
            purchase_rate_id: r.get("purchase_rate_id")?,
            hold_reason: r.get("hold_reason")?,
            paid_amount: r.get("paid_amount")?,
            payment_snapshot: r.get("payment_snapshot")?,
            manual_price: r.get("manual_price")?,
            manual_note: r.get("manual_note")?,
            bill_date: r.get("bill_date")?,
        })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct FactoryRate {
    pub base: f64,
    pub factor: f64,
}

impl Default for FactoryRate {
    fn default() -> Self {
        Self {
            base: 890.0,
            factor: 53.4,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Store {
    pub path: PathBuf,
}

impl Store {
    pub fn new(path: impl Into<PathBuf>, backup_existing: bool) -> AppResult<Self> {
        let store = Self { path: path.into() };
        if let Some(parent) = store.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        store.init_schema(backup_existing)?;
        Ok(store)
    }

    pub fn init_schema(&self, backup_existing: bool) -> AppResult<()> {
        let mut db = self.connect()?;
        let columns = table_columns(&db, "entries")?;
        let rate_cols = table_columns(&db, "purchase_rates")?;
        let needs_backup = (!columns.is_empty() && !columns.contains("workflow"))
            || (!rate_cols.is_empty() && !rate_cols.contains("target_type"));
        if backup_existing && needs_backup {
            let folder = self.path.parent().unwrap_or(Path::new(".")).join("backups");
            std::fs::create_dir_all(&folder)?;
            let name = format!(
                "{}-before-upgrade.sqlite3",
                Local::now().format("%Y-%m-%d-%H%M%S-%6f")
            );
            let mut dest = Connection::open(folder.join(name))?;
            let backup = Backup::new(&db, &mut dest)?;
            backup.run_to_completion(100, Duration::from_millis(5), None)?;
        }

        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS bills(bill TEXT PRIMARY KEY, station TEXT NOT NULL, data TEXT NOT NULL);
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
            CREATE INDEX IF NOT EXISTS entries_bill_key ON entries(UPPER(TRIM(bill)));
            CREATE INDEX IF NOT EXISTS bills_bill_key ON bills(UPPER(TRIM(bill)));",
        )?;

        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let rate_cols = table_columns(&tx, "purchase_rates")?;
        if !rate_cols.contains("target_type") {
            tx.execute_batch(
                "CREATE TABLE purchase_rates_v2(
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
                ALTER TABLE purchase_rates_v2 RENAME TO purchase_rates;",
            )?;
        }

        let columns = table_columns(&tx, "entries")?;
        let had_workflow = columns.contains("workflow");
        for (name, def) in [
            ("paid", "INTEGER NOT NULL DEFAULT 0"),
            ("paid_date", "TEXT"),
            ("workflow", "INTEGER NOT NULL DEFAULT 0"),
            ("issued_at", "TEXT"),
            ("purchase_rate_id", "INTEGER"),
            ("hold_reason", "TEXT"),
            ("paid_amount", "REAL"),
            ("payment_snapshot", "TEXT"),
            ("manual_price", "REAL"),
            ("manual_note", "TEXT"),
        ] {
            if !columns.contains(name) {
                tx.execute(&format!("ALTER TABLE entries ADD COLUMN {name} {def}"), [])?;
            }
        }
        if !columns.contains("bill_date") {
            tx.execute("ALTER TABLE entries ADD COLUMN bill_date TEXT", [])?;
            tx.execute(
                "UPDATE entries SET bill_date=normalize_bill_date(json_extract(data,'$[2]'))",
                [],
            )?;
        }
        tx.execute("CREATE INDEX IF NOT EXISTS entries_bill_date ON entries(bill_date)", [])?;
        tx.execute(
            "CREATE TRIGGER IF NOT EXISTS entries_date_insert AFTER INSERT ON entries BEGIN
                UPDATE entries SET bill_date=normalize_bill_date(json_extract(NEW.data,'$[2]')) WHERE id=NEW.id;
            END",
            [],
        )?;
        tx.execute(
            "CREATE TRIGGER IF NOT EXISTS entries_date_update AFTER UPDATE OF data ON entries BEGIN
                UPDATE entries SET bill_date=normalize_bill_date(json_extract(NEW.data,'$[2]')) WHERE id=NEW.id;
            END",
            [],
        )?;
        if !had_workflow {
            Self::migrate_payments(&tx)?;
            self.reconcile(&tx, "upgrade", true, None)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn connect(&self) -> AppResult<Connection> {
        let db = Connection::open(&self.path)?;
        db.busy_timeout(Duration::from_secs(30))?;

        db.create_scalar_function(
            "normalize_bill_date",
            1,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let raw: Option<String> = match ctx.get_raw(0) {
                    rusqlite::types::ValueRef::Null => None,
                    rusqlite::types::ValueRef::Text(b) => Some(String::from_utf8_lossy(b).into_owned()),
                    rusqlite::types::ValueRef::Integer(i) => Some(i.to_string()),
                    rusqlite::types::ValueRef::Real(f) => Some(f.to_string()),
                    rusqlite::types::ValueRef::Blob(_) => None,
                };
                Ok(bill_date(raw.as_deref()))
            },
        )?;

        db.create_scalar_function(
            "factory_revenue",
            4,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let ccs = sql_arg_f64(ctx, 0);
                let weight = sql_arg_f64(ctx, 1);
                let base = sql_arg_f64(ctx, 2);
                let factor = sql_arg_f64(ctx, 3);
                factory_revenue(ccs, weight, base, factor).map_err(|e| {
                    rusqlite::Error::UserFunctionError(Box::new(e))
                })
            },
        )?;

        db.create_scalar_function(
            "payout",
            4,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let weight = sql_arg_f64(ctx, 0);
                let price = sql_arg_f64(ctx, 1);
                let oil = sql_arg_f64(ctx, 2);
                let brake = sql_arg_f64(ctx, 3);
                payout(weight, price, oil, brake).map_err(|e| {
                    rusqlite::Error::UserFunctionError(Box::new(e))
                })
            },
        )?;

        db.create_scalar_function(
            "plate_key",
            1,
            FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let raw: Option<String> = match ctx.get_raw(0) {
                    rusqlite::types::ValueRef::Null => None,
                    rusqlite::types::ValueRef::Text(b) => Some(String::from_utf8_lossy(b).into_owned()),
                    rusqlite::types::ValueRef::Integer(i) => Some(i.to_string()),
                    rusqlite::types::ValueRef::Real(f) => Some(f.to_string()),
                    rusqlite::types::ValueRef::Blob(_) => None,
                };
                Ok(plate_key(raw.as_deref().unwrap_or("")))
            },
        )?;

        Ok(db)
    }

    pub fn owner_map(db: &Connection) -> AppResult<HashMap<String, OwnerInfo>> {
        let mut out = HashMap::new();
        let mut stmt = db.prepare(
            "SELECT v.plate_key, v.plate, v.driver_name, v.note AS vehicle_note,
                    c.id, c.name, c.family, c.aliases, c.location, c.phone, c.note
             FROM vehicles v JOIN customers c ON c.id=v.customer_id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(OwnerInfo {
                plate_key: r.get(0)?,
                plate: r.get(1)?,
                driver_name: r.get(2)?,
                vehicle_note: r.get(3)?,
                id: r.get(4)?,
                name: r.get(5)?,
                family: r.get(6)?,
                aliases: r.get(7)?,
                location: r.get(8)?,
                phone: r.get(9)?,
                note: r.get(10)?,
            })
        })?;
        for r in rows {
            let info = r?;
            out.insert(info.plate_key.clone(), info);
        }
        Ok(out)
    }

    pub fn audit(
        db: &Connection,
        entry_id: Option<i64>,
        action: &str,
        before: Option<&Value>,
        after: Option<&Value>,
    ) -> AppResult<()> {
        let b_str = serde_json::to_string(&before.cloned().unwrap_or(Value::Null))?;
        let a_str = serde_json::to_string(&after.cloned().unwrap_or(Value::Null))?;
        db.execute(
            "INSERT INTO history(entry_id,action,before_data,after_data) VALUES(?,?,?,?)",
            params![entry_id, action, b_str, a_str],
        )?;
        Ok(())
    }

    pub fn payment_snapshot_json(
        data: &[Value],
        price: f64,
        brake: f64,
        purchase_rate_id: Option<i64>,
        day: &str,
        total: f64,
        source: &str,
    ) -> AppResult<String> {
        let snap = json!({
            "date": day,
            "amount": total,
            "price": price,
            "weight": data.get(4).cloned().unwrap_or(Value::Null),
            "oil": data.get(7).cloned().unwrap_or(Value::Null),
            "brake": brake,
            "purchase_rate_id": purchase_rate_id,
            "source": source,
        });
        Ok(serde_json::to_string(&snap)?)
    }

    fn migrate_payments(db: &Connection) -> AppResult<()> {
        let mut stmt = db.prepare(
            "SELECT e.id,e.bill,e.paid_date,(
                SELECT after_data FROM history WHERE entry_id=e.id AND action='payment' ORDER BY id DESC LIMIT 1
            ) AS evidence
            FROM entries e WHERE e.paid=1",
        )?;
        let rows: Vec<(i64, String, Option<String>, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .collect::<Result<_, _>>()?;

        for (id, bill, paid_date, evidence) in rows {
            let Some(ev) = evidence else { continue };
            let Ok(old) = serde_json::from_str::<Value>(&ev) else { continue };
            let paid_ok = old.get("paid").and_then(|v| v.as_i64().map(|n| n != 0).or_else(|| v.as_bool())).unwrap_or(false);
            if !paid_ok {
                continue;
            }
            if old.get("bill").and_then(Value::as_str) != Some(bill.as_str()) {
                continue;
            }
            let old_paid_date = old.get("paid_date").and_then(Value::as_str).map(String::from);
            if old_paid_date != paid_date {
                continue;
            }
            let Some(data_raw) = old.get("data").and_then(Value::as_str) else { continue };
            let Ok(data_arr) = serde_json::from_str::<Vec<Value>>(data_raw) else { continue };
            let Some(price) = old.get("price").and_then(Value::as_f64) else { continue };
            let Some(brake) = old.get("brake").and_then(Value::as_f64) else { continue };
            let Ok(total) = amount(&data_arr, price, brake) else { continue };
            let pr_id = old.get("purchase_rate_id").and_then(Value::as_i64);
            let snapshot = Self::payment_snapshot_json(
                &data_arr,
                price,
                brake,
                pr_id,
                paid_date.as_deref().unwrap_or(""),
                total,
                "history",
            )?;
            db.execute(
                "UPDATE entries SET paid_amount=?,payment_snapshot=? WHERE id=?",
                params![total, snapshot, id],
            )?;
        }
        Ok(())
    }

    pub fn current_amount(workflow: i64, status: &str, price: f64, brake: f64, data: &[Value]) -> Option<f64> {
        if workflow != 0 && (status != "OK" || price <= 0.0) {
            return None;
        }
        amount(data, price, brake).ok()
    }

    pub fn entry_view(
        row: &EntryRow,
        rate: FactoryRate,
        owners: Option<&HashMap<String, OwnerInfo>>,
    ) -> Value {
        let data: Vec<Value> = serde_json::from_str(&row.data).unwrap_or_default();
        let plate_str = data.get(6).map(value_to_display_string).unwrap_or_default();
        let owner = if !plate_str.is_empty() {
            owners.and_then(|m| m.get(&plate_key(&plate_str))).cloned()
        } else {
            None
        };
        let current = Self::current_amount(row.workflow, &row.status, row.price, row.brake, &data);
        let weight = data
            .get(4)
            .and_then(|v| numeric_val(v).ok())
            .and_then(|d| rust_decimal::prelude::ToPrimitive::to_f64(&d))
            .unwrap_or(0.0);
        let paid_amt = row.paid_amount;
        let is_paid = row.paid != 0;
        let amount_val = if is_paid { paid_amt } else { current };
        let payment_review = is_paid && paid_amt.is_none();
        let difference = match (is_paid, current, paid_amt) {
            (true, Some(c), Some(p)) => {
                if let (Ok(cd), Ok(pd)) = (numeric_f64(c), numeric_f64(p)) {
                    Some(round_money_dec(cd - pd))
                } else {
                    None
                }
            }
            _ => None,
        };
        let snap: Value = row
            .payment_snapshot
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(Value::Null);

        let mut figures = crate::math::Profitability::default();
        if current.is_some() && amount_val.is_some() {
            if let Ok(mut f) = profitability(&data, row.price, row.brake, &row.status, rate.base, rate.factor) {
                if is_paid {
                    if let (Some(fm), Some(p)) = (f.factory_money, paid_amt) {
                        f.profit = Some(((fm - p) * 100.0).round() / 100.0);
                    }
                }
                figures = f;
            }
        }

        json!({
            "id": row.id,
            "station": row.station,
            "bill": row.bill,
            "data": data,
            "price": row.price,
            "brake": row.brake,
            "status": row.status,
            "run": row.run,
            "created": row.created,
            "paid": row.paid,
            "paid_date": row.paid_date,
            "workflow": row.workflow,
            "issued_at": row.issued_at,
            "purchase_rate_id": row.purchase_rate_id,
            "hold_reason": row.hold_reason,
            "paid_amount": row.paid_amount,
            "payment_snapshot": snap,
            "manual_price": row.manual_price,
            "manual_note": row.manual_note,
            "bill_date": row.bill_date,
            "owner": owner,
            "weight": weight,
            "current_amount": current,
            "amount": amount_val,
            "payment_review": payment_review,
            "difference": difference,
            "factory_price": figures.factory_price,
            "factory_money": figures.factory_money,
            "profit": figures.profit,
        })
    }

    pub fn assess(
        rates: &PurchaseRates,
        bill: &str,
        data: &[Value],
        issued_at: Option<&str>,
        manual_price: Option<f64>,
    ) -> (Option<PurchaseRateRule>, &'static str, Option<&'static str>) {
        let day_raw = data.get(2).map(value_to_display_string);
        let Some(day) = bill_date(day_raw.as_deref()) else {
            return (None, "รอตรวจข้อมูล", Some("วันที่ในไฟล์สำนักงานอ่านไม่ได้"));
        };
        let nums = [4usize, 5, 7, 8]
            .into_iter()
            .map(|i| data.get(i).map(numeric_val).transpose().map(|o| o.unwrap_or(Decimal::ZERO)))
            .collect::<AppResult<Vec<_>>>();
        let Ok(vals) = nums else {
            return (
                None,
                "รอตรวจข้อมูล",
                Some("ตรวจน้ำหนักสุทธิ CCS และข้อมูลน้ำมันใน Excel"),
            );
        };
        let (weight, ccs, oil, liters) = (vals[0], vals[1], vals[2], vals[3]);
        if weight <= Decimal::ZERO || ccs < Decimal::ZERO || oil < Decimal::ZERO || liters < Decimal::ZERO {
            return (
                None,
                "รอตรวจข้อมูล",
                Some("ตรวจน้ำหนักสุทธิ CCS และข้อมูลน้ำมันใน Excel"),
            );
        }
        let oil_empty = matches!(data.get(7), None | Some(Value::Null))
            || matches!(data.get(7), Some(Value::String(s)) if s.is_empty());
        if liters > Decimal::ZERO && oil_empty {
            return (
                None,
                "รอตรวจค่าน้ำมัน",
                Some("มีจำนวนลิตรและช่องยอดค่าน้ำมันว่าง"),
            );
        }
        if let Some(mp) = manual_price {
            match numeric_f64(mp) {
                Ok(d) if d > Decimal::ZERO => return (None, "OK", None),
                _ => return (None, "รอตรวจราคา", Some("ราคาเฉพาะบิลไม่ถูกต้อง")),
            }
        }
        let plate_str = data.get(6).map(value_to_display_string);
        let (rule, reason) = rates.resolve(
            bill,
            data.get(3).unwrap_or(&Value::Null),
            &day,
            issued_at,
            plate_str.as_deref(),
        );
        if rule.is_none() {
            let status = if reason == "รอเวลาออกบิล" {
                "รอเวลาออกบิล"
            } else {
                "รอตรวจราคา"
            };
            return (None, status, Some(reason));
        }
        (rule, "OK", None)
    }

    pub fn reconcile(
        &self,
        db: &Connection,
        action: &str,
        include_legacy: bool,
        entry_id: Option<i64>,
    ) -> AppResult<usize> {
        let rates = PurchaseRates::load(db)?;
        let mut conditions: Vec<&str> = Vec::new();
        if !include_legacy {
            conditions.push("e.workflow=1");
        }
        if entry_id.is_some() {
            conditions.push("e.id=?");
        }
        let where_sql = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };

        let duplicates: HashSet<String> = {
            let mut stmt = db.prepare(
                "SELECT UPPER(TRIM(bill)) FROM entries GROUP BY UPPER(TRIM(bill)) HAVING COUNT(*)>1",
            )?;
            let iter = stmt.query_map([], |r| r.get::<_, String>(0))?;
            iter.collect::<Result<_, _>>()?
        };

        let sql = format!(
            "SELECT e.*, b.data AS latest_data, b.station AS latest_station
             FROM entries e LEFT JOIN bills b ON b.bill=(
                 SELECT bill FROM bills WHERE UPPER(TRIM(bill))=UPPER(TRIM(e.bill)) ORDER BY bill LIMIT 1
             ) {where_sql}"
        );
        let rows: Vec<(EntryRow, Option<String>, Option<String>)> = {
            let mut stmt = db.prepare(&sql)?;
            let mapper = |r: &Row| {
                Ok((
                    EntryRow::from_row(r)?,
                    r.get::<_, Option<String>>("latest_data")?,
                    r.get::<_, Option<String>>("latest_station")?,
                ))
            };
            if let Some(eid) = entry_id {
                stmt.query_map([eid], mapper)?.collect::<Result<_, _>>()?
            } else {
                stmt.query_map([], mapper)?.collect::<Result<_, _>>()?
            }
        };

        let mut updated = 0usize;
        for (entry, mut latest_data, mut latest_station) in rows {
            let mut issued_at = entry.issued_at.clone();
            let mut rule = None;
            let bill_norm = normalize_bill(&entry.bill);
            let (status, reason): (&str, Option<&str>) = if duplicates.contains(&bill_norm) {
                latest_data = None;
                latest_station = None;
                ("รอตรวจบิลซ้ำ", Some("พบรายการเดิมหลายรายการสำหรับเลขบิลนี้"))
            } else if let Some(ref ld) = latest_data {
                let data: Vec<Value> = serde_json::from_str(ld).unwrap_or_default();
                let day_raw = data.get(2).map(value_to_display_string);
                let day = bill_date(day_raw.as_deref());
                if let Some(ref ia) = issued_at {
                    if ia.get(..10) != day.as_deref() {
                        issued_at = None;
                    }
                }
                let (r, st, reas) = Self::assess(&rates, &bill_norm, &data, issued_at.as_deref(), entry.manual_price);
                rule = r;
                (st, reas)
            } else {
                ("ไม่พบข้อมูล", Some("บิลไม่อยู่ในไฟล์สำนักงานล่าสุด"))
            };

            let manual = entry.manual_price;
            let price = if let (Some(mp), "OK") = (manual, status) {
                mp
            } else {
                rule.as_ref().map(|r| r.price).unwrap_or(0.0)
            };
            let purchase_rate_id = if manual.is_some() && status == "OK" {
                None
            } else {
                rule.as_ref().map(|r| r.id)
            };
            let new_data = latest_data.unwrap_or_else(|| entry.data.clone());
            let new_station = latest_station.unwrap_or_else(|| entry.station.clone());
            let new_reason = reason.map(String::from);

            if entry.workflow == 1
                && entry.status == status
                && entry.hold_reason == new_reason
                && entry.issued_at == issued_at
                && entry.purchase_rate_id == purchase_rate_id
                && entry.price == price
                && entry.data == new_data
                && entry.station == new_station
            {
                continue;
            }

            let before_val = serde_json::to_value(&entry)?;
            db.execute(
                "UPDATE entries SET workflow=1,status=?,hold_reason=?,issued_at=?,purchase_rate_id=?,price=?,data=?,station=? WHERE id=?",
                params![status, new_reason, issued_at, purchase_rate_id, price, new_data, new_station, entry.id],
            )?;
            let mut after = entry.clone();
            after.workflow = 1;
            after.status = status.to_string();
            after.hold_reason = new_reason;
            after.issued_at = issued_at;
            after.purchase_rate_id = purchase_rate_id;
            after.price = price;
            after.data = new_data;
            after.station = new_station;
            let after_val = serde_json::to_value(&after)?;
            Self::audit(db, Some(entry.id), action, Some(&before_val), Some(&after_val))?;
            updated += 1;
        }
        Ok(updated)
    }

    pub fn set_issued_time(&self, entry_id: i64, value: &str, expected_day: Option<&str>) -> AppResult<()> {
        let clock = paper_time(value)?;
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = tx
            .query_row(
                "SELECT * FROM entries WHERE id=? AND workflow=1",
                [entry_id],
                EntryRow::from_row,
            )
            .optional()?;
        let Some(row) = row else {
            return Err(AppError::bad_request("บิลนี้ยังระบุเวลาออกบิลไม่ได้"));
        };
        let Some(ref bdate) = row.bill_date else {
            return Err(AppError::bad_request("บิลนี้ยังระบุเวลาออกบิลไม่ได้"));
        };
        if row.status == "ไม่พบข้อมูล" || row.status == "รอตรวจบิลซ้ำ" {
            return Err(AppError::bad_request("บิลนี้ยังระบุเวลาออกบิลไม่ได้"));
        }
        if expected_day != Some(bdate.as_str()) {
            return Err(AppError::bad_request("วันที่ในบิลเปลี่ยนแล้ว กรุณาเปิดรายละเอียดใหม่"));
        }
        let before_val = serde_json::to_value(&row)?;
        let issued_at = format!("{bdate}T{clock}");
        tx.execute("UPDATE entries SET issued_at=? WHERE id=?", params![issued_at, entry_id])?;
        let mut after_val = before_val.clone();
        after_val["issued_at"] = Value::String(issued_at);
        after_val["source"] = Value::String("บิลกระดาษ".to_string());
        Self::audit(&tx, Some(entry_id), "paper_time", Some(&before_val), Some(&after_val))?;
        self.reconcile(&tx, "reprice", false, Some(entry_id))?;
        tx.commit()?;
        Ok(())
    }

    pub fn factory_rate(db: &Connection, day: Option<&str>) -> FactoryRate {
        db.query_row(
            "SELECT base,factor FROM factory_rates WHERE start<=? ORDER BY start DESC LIMIT 1",
            [day.unwrap_or("0001-01-01")],
            |r| Ok(FactoryRate { base: r.get(0)?, factor: r.get(1)? }),
        )
        .unwrap_or_default()
    }

    pub fn dashboard(
        &self,
        station: &str,
        start: &str,
        end: &str,
        status: &str,
        grade: &str,
    ) -> AppResult<Value> {
        for v in [start, end] {
            if !v.is_empty() && NaiveDate::parse_from_str(v, "%Y-%m-%d").is_err() {
                return Err(AppError::bad_request("วันที่กรองข้อมูลไม่ถูกต้อง"));
            }
        }
        if !start.is_empty() && !end.is_empty() && start > end {
            return Err(AppError::bad_request("วันเริ่มต้นต้องไม่เกินวันสิ้นสุด"));
        }
        const VALID_STATUS: [&str; 8] = [
            "",
            "OK",
            "ไม่พบข้อมูล",
            "รอตรวจราคา",
            "รอตรวจข้อมูล",
            "รอตรวจค่าน้ำมัน",
            "รอเวลาออกบิล",
            "รอตรวจบิลซ้ำ",
        ];
        if !VALID_STATUS.contains(&status) {
            return Err(AppError::bad_request("สถานะไม่ถูกต้อง"));
        }

        let mut where_parts: Vec<&str> = Vec::new();
        let mut args: Vec<String> = Vec::new();
        for (clause, val) in [
            (STATION_SQL, station),
            ("bill_date>=?", start),
            ("bill_date<=?", end),
            ("status=?", status),
            ("CAST(json_extract(data,'$[3]') AS TEXT)=?", grade),
        ] {
            if !val.is_empty() {
                where_parts.push(clause);
                args.push(val.to_string());
            }
        }
        let condition = if where_parts.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", where_parts.join(" AND "))
        };

        let cte = format!(
            "WITH selected AS (SELECT *,
                COALESCE(CAST(json_extract(data,'$[4]') AS REAL),0) weight,
                COALESCE(CAST(json_extract(data,'$[5]') AS REAL),0) ccs,
                COALESCE(CAST(json_extract(data,'$[7]') AS REAL),0) oil,
                COALESCE(CAST(json_extract(data,'$[8]') AS REAL),0) liters,
                COALESCE((SELECT base FROM factory_rates WHERE start<=COALESCE(entries.bill_date,'0001-01-01') ORDER BY start DESC LIMIT 1),890) factory_base,
                COALESCE((SELECT factor FROM factory_rates WHERE start<=COALESCE(entries.bill_date,'0001-01-01') ORDER BY start DESC LIMIT 1),53.4) factory_factor
                FROM entries{condition}),
            quoted AS (SELECT *,
                CASE WHEN workflow=0 OR (status='OK' AND price>0) THEN payout(weight,price,oil,brake) END AS current_amount,
                CASE WHEN status='OK' AND price>0 AND (paid=0 OR paid_amount IS NOT NULL)
                    THEN factory_revenue(ccs,weight,factory_base,factory_factor) END AS factory_money
                FROM selected),
            calculated AS (SELECT *,
                CASE WHEN paid=1 THEN paid_amount ELSE current_amount END money,
                factory_money - CASE WHEN paid=1 THEN paid_amount ELSE current_amount END profit
                FROM quoted) "
        );

        let aggregate = "COUNT(*) count,COALESCE(SUM(profit),0) profit,COALESCE(SUM(factory_money),0) factory_money,COALESCE(SUM(CASE WHEN profit>0 THEN profit ELSE 0 END),0) profit_positive,COALESCE(SUM(CASE WHEN profit<0 THEN -profit ELSE 0 END),0) loss,COALESCE(SUM(weight),0) weight,COALESCE(SUM(money),0) money,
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
            COALESCE(SUM(CASE WHEN bill_date IS NULL THEN 1 ELSE 0 END),0) undated";

        let db = self.connect()?;
        db.execute(
            &format!("CREATE TEMP TABLE dashboard_calculated AS {cte}SELECT * FROM calculated"),
            params_from_iter(args.iter()),
        )?;

        let mut totals = db.query_row(
            &format!("SELECT {aggregate} FROM dashboard_calculated"),
            [],
            aggregate_row_to_json,
        )?;
        let weight = totals["weight"].as_f64().unwrap_or(0.0);
        let gross = totals["gross"].as_f64().unwrap_or(0.0);
        let count = totals["count"].as_i64().unwrap_or(0) as f64;
        let ok = totals["ok"].as_i64().unwrap_or(0) as f64;
        totals["avg_price"] = json!(if weight != 0.0 { gross / weight } else { 0.0 });
        totals["avg_weight"] = json!(if count != 0.0 { weight / count } else { 0.0 });
        totals["ok_rate"] = json!(if count != 0.0 { ok * 100.0 / count } else { 0.0 });

        let daily: Vec<Value> = {
            let mut stmt = db.prepare(
                "SELECT bill_date date,COUNT(*) count,SUM(weight) weight,SUM(money) money
                 FROM dashboard_calculated WHERE bill_date IS NOT NULL
                 GROUP BY bill_date ORDER BY bill_date",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(json!({
                    "date": r.get::<_, String>(0)?,
                    "count": r.get::<_, i64>(1)?,
                    "weight": r.get::<_, f64>(2)?,
                    "money": r.get::<_, Option<f64>>(3)?,
                }))
            })?;
            rows.collect::<Result<_, _>>()?
        };

        let stations: Vec<Value> = {
            let mut stmt = db.prepare(&format!(
                "SELECT station,{aggregate} FROM dashboard_calculated GROUP BY station ORDER BY weight DESC,station"
            ))?;
            let rows = stmt.query_map([], |r| {
                let mut obj = aggregate_row_to_json(r)?;
                obj["station"] = json!(r.get::<_, String>("station")?);
                Ok(obj)
            })?;
            rows.collect::<Result<_, _>>()?
        };

        let grades: Vec<Value> = {
            let mut stmt = db.prepare(
                "SELECT COALESCE(CAST(json_extract(data,'$[3]') AS TEXT),'ไม่ระบุ') grade,COUNT(*) count,SUM(weight) weight
                 FROM dashboard_calculated GROUP BY grade ORDER BY weight DESC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(json!({
                    "grade": r.get::<_, String>(0)?,
                    "count": r.get::<_, i64>(1)?,
                    "weight": r.get::<_, f64>(2)?,
                }))
            })?;
            rows.collect::<Result<_, _>>()?
        };

        let available_stations: Vec<String> = {
            let mut stmt = db.prepare("SELECT DISTINCT station FROM entries ORDER BY 1")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<_, _>>()?
        };

        let available_grades: Vec<String> = {
            let mut stmt = db.prepare(
                "SELECT DISTINCT CAST(json_extract(data,'$[3]') AS TEXT) grade FROM entries WHERE grade IS NOT NULL ORDER BY grade",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<_, _>>()?
        };

        let bounds = db.query_row(
            "SELECT MIN(bill_date) start,MAX(bill_date) end,COUNT(*) total FROM entries",
            [],
            |r| {
                Ok(json!({
                    "start": r.get::<_, Option<String>>(0)?,
                    "end": r.get::<_, Option<String>>(1)?,
                    "total": r.get::<_, i64>(2)?,
                }))
            },
        )?;

        Ok(json!({
            "totals": totals,
            "daily": daily,
            "stations": stations,
            "grades": grades,
            "available_stations": available_stations,
            "available_grades": available_grades,
            "bounds": bounds,
        }))
    }

    pub fn bill_preview(&self, raw_bill: &str) -> AppResult<Value> {
        let bill = normalize_bill(raw_bill);
        if !is_valid_bill(&bill) {
            return Err(AppError::bad_request("รูปแบบบิลยังไม่สมบูรณ์"));
        }
        let db = self.connect()?;
        let owners = Self::owner_map(&db)?;
        if let Some(saved) = db
            .query_row(
                "SELECT * FROM entries WHERE UPPER(TRIM(bill))=? ORDER BY paid DESC,id LIMIT 1",
                [&bill],
                EntryRow::from_row,
            )
            .optional()?
        {
            let mut view = Self::entry_view(&saved, Self::factory_rate(&db, saved.bill_date.as_deref()), Some(&owners));
            view["saved"] = json!(true);
            return Ok(view);
        }
        let rec: Option<(String, String, String)> = db
            .query_row(
                "SELECT bill,station,data FROM bills WHERE UPPER(TRIM(bill))=?",
                [&bill],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((_b, station, data_str)) = rec else {
            return Err(AppError::bad_request("ไม่พบข้อมูลบิลในฐานข้อมูล"));
        };
        let data: Vec<Value> = serde_json::from_str(&data_str)?;
        let plate_str = data.get(6).map(value_to_display_string).unwrap_or_default();
        let owner = if !plate_str.is_empty() {
            owners.get(&plate_key(&plate_str)).cloned()
        } else {
            None
        };
        Ok(json!({
            "bill": bill,
            "station": station,
            "data": data,
            "owner": owner,
            "saved": false,
        }))
    }

    pub fn dashboard_issues(
        &self,
        issue: &str,
        station: &str,
        start: &str,
        end: &str,
        status: &str,
        grade: &str,
        limit: i64,
    ) -> AppResult<Vec<Value>> {
        let issue_sql = match issue {
            "not_found" => "status='ไม่พบข้อมูล'",
            "unpriced" => "((workflow=0 AND price=0) OR status='รอตรวจราคา')",
            "pending" => "(workflow=1 AND status!='OK')",
            "payment_review" => "(paid=1 AND paid_amount IS NULL)",
            _ => return Err(AppError::bad_request("ประเภทรายการตรวจสอบไม่ถูกต้อง")),
        };
        self.dashboard(station, start, end, status, grade)?;
        let mut where_parts: Vec<&str> = Vec::new();
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        for (clause, val) in [
            (STATION_SQL, station),
            ("bill_date>=?", start),
            ("bill_date<=?", end),
            ("status=?", status),
            ("CAST(json_extract(data,'$[3]') AS TEXT)=?", grade),
        ] {
            if !val.is_empty() {
                where_parts.push(clause);
                args.push(rusqlite::types::Value::Text(val.to_string()));
            }
        }
        where_parts.push(issue_sql);
        args.push(rusqlite::types::Value::Integer(limit.clamp(1, 500)));
        let sql = format!(
            "SELECT * FROM entries WHERE {} ORDER BY id DESC LIMIT ?",
            where_parts.join(" AND ")
        );
        let db = self.connect()?;
        let owners = Self::owner_map(&db)?;
        let mut stmt = db.prepare(&sql)?;
        let rows: Vec<EntryRow> = stmt
            .query_map(params_from_iter(args.iter()), EntryRow::from_row)?
            .collect::<Result<_, _>>()?;
        Ok(rows
            .iter()
            .map(|r| Self::entry_view(r, Self::factory_rate(&db, r.bill_date.as_deref()), Some(&owners)))
            .collect())
    }

    pub fn import_excel(&self, path: &Path, include_entries: bool) -> AppResult<Value> {
        let mut book = open_workbook_auto(path)
            .map_err(|_| AppError::bad_request("อ่านไฟล์ Excel ไม่ได้ กรุณาเลือกไฟล์ .xlsx"))?;
        let names = book.sheet_names().to_vec();
        let source_name = if names.iter().any(|n| n == "DataBase") {
            "DataBase".to_string()
        } else if names.len() == 1 {
            names[0].clone()
        } else {
            return Err(AppError::bad_request("ไฟล์ต้องมีชีต DataBase"));
        };

        let source_range = book
            .worksheet_range(&source_name)
            .map_err(|_| AppError::bad_request("อ่านชีต DataBase ไม่ได้"))?;

        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let has_office: Option<i64> = tx
            .query_row("SELECT 1 FROM office_imports LIMIT 1", [], |r| r.get(0))
            .optional()?;
        if has_office.is_some() {
            return Err(AppError::bad_request(
                "กรุณานำเข้าผ่านหน้าตรวจไฟล์รายวัน หรือระบุ --office-sent-at",
            ));
        }
        tx.execute("DELETE FROM bills", [])?;
        tx.execute("DELETE FROM stations", [])?;

        let mut count = 0usize;
        let mut duplicates = 0usize;
        let mut imported = 0usize;
        {
            let mut ins_bill = tx.prepare("INSERT OR IGNORE INTO bills VALUES(?,?,?)")?;
            let mut ins_st = tx.prepare("INSERT OR IGNORE INTO stations VALUES(?,?)")?;
            for row in source_range.rows() {
                if row.len() < 14 {
                    continue;
                }
                let bill = value_to_display_string(&cell_to_json(&row[2])).trim().to_string();
                if !bill.contains('/') {
                    continue;
                }
                let code = crate::purchase::station_code(&bill);
                let station = if code == "000" {
                    "รวมโรงงาน".to_string()
                } else {
                    value_to_display_string(&cell_to_json(&row[4])).trim().to_string()
                };
                if station.is_empty() {
                    continue;
                }
                let data: Vec<Value> = MAP.iter().map(|&idx| cell_to_json(&row[idx])).collect();
                let data_json = serde_json::to_string(&data)?;
                let saved = ins_bill.execute(params![bill, station, data_json])?;
                count += saved;
                duplicates += 1 - saved;
                ins_st.execute(params![code, station])?;
            }
        }
        if count == 0 {
            return Err(AppError::bad_request("ไม่พบข้อมูลบิลที่นำเข้าได้"));
        }

        if include_entries {
            for sheet_name in &names {
                if sheet_name == &source_name || sheet_name == "BillIndex" {
                    continue;
                }
                let Ok(range) = book.worksheet_range(sheet_name) else { continue };
                for row in range.rows().skip(2) {
                    if row.len() < 20 {
                        continue;
                    }
                    let c19 = value_to_display_string(&cell_to_json(&row[19]));
                    let c1 = value_to_display_string(&cell_to_json(&row[1]));
                    let raw = if !c19.trim().is_empty() { c19 } else { c1 };
                    let bill = normalize_bill(&raw);
                    if !bill.contains('/') {
                        continue;
                    }
                    let exists: Option<i64> = tx
                        .query_row(
                            "SELECT 1 FROM entries WHERE UPPER(TRIM(bill))=?",
                            [&bill],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if exists.is_some() {
                        continue;
                    }
                    let source: Option<(String, String)> = tx
                        .query_row(
                            "SELECT station,data FROM bills WHERE bill=?",
                            [&bill],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .optional()?;
                    let (station, data_json, status) = match source {
                        Some((st, d)) => (st, d, "OK"),
                        None => {
                            let arr: Vec<Value> = row.iter().take(9).map(cell_to_json).collect();
                            (sheet_name.clone(), serde_json::to_string(&arr)?, "ไม่พบข้อมูล")
                        }
                    };
                    let price_val = numeric_val(&cell_to_json(&row[9]))
                        .ok()
                        .and_then(|d| rust_decimal::prelude::ToPrimitive::to_f64(&d))
                        .unwrap_or(0.0);
                    let brake_val = numeric_val(&cell_to_json(&row[10]))
                        .ok()
                        .and_then(|d| rust_decimal::prelude::ToPrimitive::to_f64(&d))
                        .unwrap_or(0.0);
                    imported += tx.execute(
                        "INSERT OR IGNORE INTO entries(station,bill,data,price,brake,status,run) VALUES(?,?,?,?,?,?,?)",
                        params![station, bill, data_json, price_val, brake_val, status, run_number(&bill)],
                    )?;
                }
            }
        }

        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        tx.execute("INSERT OR REPLACE INTO metadata VALUES('source',?)", [&file_name])?;
        tx.execute(
            "INSERT OR REPLACE INTO metadata VALUES('legacy_import_revision',?)",
            [Uuid::new_v4().simple().to_string()],
        )?;
        tx.commit()?;
        Ok(json!({ "bills": count, "duplicates": duplicates, "entries": imported }))
    }

    pub fn scan(&self, raw_bill: &str, price: f64, brake: f64, managed: bool) -> AppResult<Value> {
        let bill = normalize_bill(raw_bill);
        if !is_valid_bill(&bill) {
            return Err(AppError::bad_request("รูปแบบบิลผิด ต้องมีเลขบิลคั่นด้วย /"));
        }
        let price = if managed {
            0.0
        } else {
            let p = numeric_f64(price)?;
            if p < Decimal::ZERO {
                return Err(AppError::bad_request("ราคาต้องไม่ติดลบ"));
            }
            rust_decimal::prelude::ToPrimitive::to_f64(&p).unwrap_or(0.0)
        };
        let brake_d = numeric_f64(brake)?;
        let brake = rust_decimal::prelude::ToPrimitive::to_f64(&brake_d).unwrap_or(0.0);

        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let owners = Self::owner_map(&tx)?;
        if let Some(saved) = tx
            .query_row(
                "SELECT * FROM entries WHERE UPPER(TRIM(bill))=? ORDER BY paid DESC,id LIMIT 1",
                [&bill],
                EntryRow::from_row,
            )
            .optional()?
        {
            if managed {
                let mut view = Self::entry_view(
                    &saved,
                    Self::factory_rate(&tx, saved.bill_date.as_deref()),
                    Some(&owners),
                );
                view["saved"] = json!(true);
                tx.commit()?;
                return Ok(view);
            }
            return Err(AppError::bad_request(format!(
                "ข้อมูลซ้ำในสถานี {}",
                saved.station
            )));
        }

        let rec: Option<(String, String)> = tx
            .query_row(
                "SELECT station,data FROM bills WHERE UPPER(TRIM(bill))=? ORDER BY bill LIMIT 1",
                [&bill],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((station, data_str)) = rec else {
            return Err(AppError::bad_request("ไม่พบข้อมูลบิลในฐานข้อมูล"));
        };

        let (rule, status, reason, workflow) = if managed {
            let rates = PurchaseRates::load(&tx)?;
            let data: Vec<Value> = serde_json::from_str(&data_str)?;
            let (r, st, reas) = Self::assess(&rates, &bill, &data, None, None);
            (r, st, reas, 1i64)
        } else {
            (None, "OK", None, 0i64)
        };
        let final_price = rule.as_ref().map(|r| r.price).unwrap_or(price);
        let rate_id = rule.as_ref().map(|r| r.id);

        tx.execute(
            "INSERT INTO entries(station,bill,data,price,brake,status,run,workflow,purchase_rate_id,hold_reason)
             VALUES(?,?,?,?,?,?,?,?,?,?)",
            params![
                station,
                bill,
                data_str,
                final_price,
                brake,
                status,
                run_number(&bill),
                workflow,
                rate_id,
                reason
            ],
        )?;
        let last_id = tx.last_insert_rowid();
        let saved = tx.query_row(
            "SELECT * FROM entries WHERE id=?",
            [last_id],
            EntryRow::from_row,
        )?;
        if managed {
            tx.execute(
                "UPDATE failed_scans SET resolved=1 WHERE UPPER(TRIM(bill))=?",
                [&bill],
            )?;
        }
        let mut view = Self::entry_view(
            &saved,
            Self::factory_rate(&tx, saved.bill_date.as_deref()),
            Some(&owners),
        );
        view["saved"] = json!(false);
        tx.commit()?;
        Ok(view)
    }

    pub fn state(
        &self,
        station: &str,
        search: &str,
        page: i64,
        order: &str,
        quick: &str,
    ) -> AppResult<Value> {
        let page = page.max(1);
        let mut where_sql = String::from(" WHERE 1=1");
        let mut args: Vec<rusqlite::types::Value> = Vec::new();
        if !station.is_empty() {
            where_sql.push_str(" AND station=?");
            args.push(rusqlite::types::Value::Text(station.to_string()));
        }
        if !search.is_empty() {
            where_sql.push_str(" AND ");
            where_sql.push_str(SEARCH_SQL);
            for a in search_args(search) {
                args.push(rusqlite::types::Value::Text(a));
            }
        }
        let quick_sql = match quick {
            "unpaid" => Some("paid=0 AND status='OK' AND (workflow=0 OR price>0)"),
            "paid" => Some("paid=1"),
            "attention" => Some("(status!='OK' OR (paid=1 AND paid_amount IS NULL) OR (workflow=0 AND price<=0))"),
            "unassigned" => Some("plate_key(json_extract(data,'$[6]'))!='' AND TRIM(COALESCE(json_extract(data,'$[6]'),''))!='ไม่มีทะเบียน' AND NOT EXISTS(SELECT 1 FROM vehicles v WHERE v.plate_key=plate_key(json_extract(entries.data,'$[6]')))"),
            _ => None,
        };
        if let Some(q) = quick_sql {
            where_sql.push_str(" AND ");
            where_sql.push_str(q);
        }
        let sort = match order {
            "asc" => "run ASC,id ASC",
            "desc" => "run DESC,id DESC",
            _ => "id DESC",
        };

        let db = self.connect()?;
        let owners = Self::owner_map(&db)?;

        let mut row_args = args.clone();
        row_args.push(rusqlite::types::Value::Integer((page - 1) * 100));
        let rows: Vec<EntryRow> = {
            let mut stmt = db.prepare(&format!(
                "SELECT * FROM entries{where_sql} ORDER BY {sort} LIMIT 100 OFFSET ?"
            ))?;
            let out = stmt
                .query_map(params_from_iter(row_args.iter()), EntryRow::from_row)?
                .collect::<Result<_, _>>()?;
            out
        };

        let totals = db.query_row(
            &format!(
                "SELECT COUNT(*) count,SUM(CAST(json_extract(data,'$[4]') AS REAL)) weight,
                 SUM(CASE WHEN paid=1 THEN paid_amount WHEN workflow=0 OR (status='OK' AND price>0)
                 THEN payout(CAST(json_extract(data,'$[4]') AS REAL),price,
                             CAST(json_extract(data,'$[7]') AS REAL),brake) END) money FROM entries{where_sql}"
            ),
            params_from_iter(args.iter()),
            |r| {
                Ok(json!({
                    "count": r.get::<_, i64>(0)?,
                    "weight": r.get::<_, Option<f64>>(1)?,
                    "money": r.get::<_, Option<f64>>(2)?,
                }))
            },
        )?;

        let stations: Vec<String> = {
            let mut stmt = db.prepare("SELECT DISTINCT station FROM entries ORDER BY 1")?;
            let iter = stmt.query_map([], |r| r.get::<_, String>(0))?;
            iter.collect::<Result<_, _>>()?
        };
        let source: String = db
            .query_row("SELECT value FROM metadata WHERE key='source'", [], |r| r.get(0))
            .optional()?
            .unwrap_or_default();
        let records: Vec<Value> = rows
            .iter()
            .map(|r| Self::entry_view(r, Self::factory_rate(&db, r.bill_date.as_deref()), Some(&owners)))
            .collect();
        let office: Option<Value> = db
            .query_row(
                "SELECT sent_at,created FROM office_imports ORDER BY id DESC LIMIT 1",
                [],
                |r| {
                    Ok(json!({
                        "sent_at": r.get::<_, String>(0)?,
                        "created": r.get::<_, Option<String>>(1)?,
                    }))
                },
            )
            .optional()?;
        let db_count: i64 = db.query_row("SELECT COUNT(*) FROM bills", [], |r| r.get(0))?;
        let failed_count: i64 = db.query_row(
            "SELECT COUNT(*) FROM failed_scans WHERE resolved=0",
            [],
            |r| r.get(0),
        )?;

        Ok(json!({
            "entries": records,
            "stations": stations,
            "totals": totals,
            "page": page,
            "db_count": db_count,
            "source": source,
            "office": office,
            "failed_count": failed_count,
        }))
    }

    pub fn update(&self, id: i64, price: f64, brake: f64) -> AppResult<()> {
        let p = rust_decimal::prelude::ToPrimitive::to_f64(&numeric_f64(price)?).unwrap_or(0.0);
        let b = rust_decimal::prelude::ToPrimitive::to_f64(&numeric_f64(brake)?).unwrap_or(0.0);
        let db = self.connect()?;
        if db.execute("UPDATE entries SET price=?,brake=? WHERE id=?", params![p, b, id])? == 0 {
            return Err(AppError::bad_request("ไม่พบรายการ"));
        }
        Ok(())
    }

    pub fn delete(&self, id: i64) -> AppResult<()> {
        let db = self.connect()?;
        db.execute("DELETE FROM entries WHERE id=?", [id])?;
        Ok(())
    }

    pub fn recheck(&self) -> AppResult<usize> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let legacy: Vec<(i64, String)> = {
            let mut stmt = tx.prepare("SELECT id,bill FROM entries WHERE workflow=0")?;
            let iter = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            iter.collect::<Result<_, _>>()?
        };
        let mut updated = 0usize;
        for (id, bill) in legacy {
            let source: Option<String> = tx
                .query_row("SELECT data FROM bills WHERE bill=?", [&bill], |r| r.get(0))
                .optional()?;
            if let Some(d) = source {
                tx.execute("UPDATE entries SET data=?,status='OK' WHERE id=?", params![d, id])?;
                updated += 1;
            } else {
                tx.execute("UPDATE entries SET status='ไม่พบข้อมูล' WHERE id=?", [id])?;
            }
        }
        updated += self.reconcile(&tx, "recheck", false, None)?;
        tx.commit()?;
        Ok(updated)
    }
}

pub fn is_valid_bill(bill: &str) -> bool {
    static BILL_RE: OnceLock<Regex> = OnceLock::new();
    let re = BILL_RE.get_or_init(|| Regex::new(r"^[^/\s]+/[^/\s]+$").unwrap());
    re.is_match(bill)
}

fn table_columns(db: &Connection, table: &str) -> AppResult<HashSet<String>> {
    let mut stmt = db.prepare(&format!("PRAGMA table_info({table})"))?;
    let iter = stmt.query_map([], |r| r.get::<_, String>(1))?;
    Ok(iter.collect::<Result<_, _>>()?)
}

fn sql_arg_f64(ctx: &rusqlite::functions::Context<'_>, idx: usize) -> f64 {
    match ctx.get_raw(idx) {
        rusqlite::types::ValueRef::Null => 0.0,
        rusqlite::types::ValueRef::Integer(i) => i as f64,
        rusqlite::types::ValueRef::Real(f) => f,
        rusqlite::types::ValueRef::Text(b) => {
            String::from_utf8_lossy(b).trim().parse::<f64>().unwrap_or(0.0)
        }
        rusqlite::types::ValueRef::Blob(_) => 0.0,
    }
}

fn aggregate_row_to_json(r: &Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "count": r.get::<_, i64>("count")?,
        "profit": r.get::<_, f64>("profit")?,
        "factory_money": r.get::<_, f64>("factory_money")?,
        "profit_positive": r.get::<_, f64>("profit_positive")?,
        "loss": r.get::<_, f64>("loss")?,
        "weight": r.get::<_, f64>("weight")?,
        "money": r.get::<_, f64>("money")?,
        "paid_money": r.get::<_, f64>("paid_money")?,
        "unpaid_money": r.get::<_, f64>("unpaid_money")?,
        "pending_weight": r.get::<_, f64>("pending_weight")?,
        "paid_latest": r.get::<_, Option<f64>>("paid_latest")?.unwrap_or(0.0),
        "payment_difference": r.get::<_, Option<f64>>("payment_difference")?.unwrap_or(0.0),
        "payment_review": r.get::<_, i64>("payment_review")?,
        "pending": r.get::<_, i64>("pending")?,
        "not_found": r.get::<_, i64>("not_found")?,
        "oil": r.get::<_, f64>("oil")?,
        "liters": r.get::<_, f64>("liters")?,
        "gross": r.get::<_, f64>("gross")?,
        "avg_ccs": r.get::<_, f64>("avg_ccs")?,
        "ok": r.get::<_, i64>("ok")?,
        "unpriced": r.get::<_, i64>("unpriced")?,
        "undated": r.get::<_, i64>("undated")?,
    }))
}
