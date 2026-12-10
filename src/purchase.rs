use crate::error::{AppError, AppResult};
use crate::math::value_to_display_string;
use chrono::{Datelike, NaiveDateTime, NaiveTime};
use regex::Regex;
use rusqlite::Connection;
use rust_decimal::Decimal;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::str::FromStr;
use std::sync::OnceLock;

pub const TARGET_TYPES: [&str; 4] = ["", "customer", "family", "location"];

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn normalize_bill(value: &str) -> String {
    static QR_RE: OnceLock<Regex> = OnceLock::new();
    let mut text = value.trim().to_string();
    let lower = text.to_ascii_lowercase();
    if text.contains('?') || lower.starts_with("http") {
        let re = QR_RE.get_or_init(|| Regex::new(r"(?i)[?&]n=([^&]+)").unwrap());
        if let Some(caps) = re.captures(&text) {
            text = percent_decode(&caps[1]).trim().to_string();
        }
    }
    text.chars()
        .map(|c| {
            if c.is_ascii_lowercase() {
                c.to_ascii_uppercase()
            } else {
                c
            }
        })
        .collect()
}

pub fn normalize_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn plate_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_uppercase()
}

pub fn station_code(bill: &str) -> String {
    let prefix = bill.split_once('/').map(|(l, _)| l).unwrap_or(bill);
    let chars: Vec<char> = prefix.chars().collect();
    if chars.len() <= 3 {
        prefix.to_string()
    } else {
        chars[chars.len() - 3..].iter().collect()
    }
}

pub fn grade_code(value: &Value) -> String {
    static NUM_RE: OnceLock<Regex> = OnceLock::new();
    let text = value_to_display_string(value).trim().to_string();
    let re = NUM_RE.get_or_init(|| Regex::new(r"^\d{1,12}(?:\.\d{1,8})?$").unwrap());
    if !re.is_match(&text) {
        return text;
    }
    if let Ok(d) = Decimal::from_str(&text) {
        return d.normalize().to_string();
    }
    text
}

pub fn grade_code_str(value: &str) -> String {
    grade_code(&Value::String(value.to_string()))
}

pub fn local_timestamp(value: &str) -> AppResult<String> {
    static TS_RE: OnceLock<Regex> = OnceLock::new();
    let re = TS_RE.get_or_init(|| Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$").unwrap());
    if !re.is_match(value) {
        return Err(AppError::bad_request("กรุณาระบุวันที่และเวลาไทย"));
    }
    let parsed = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M"))
        .map_err(|_| AppError::bad_request("กรุณาระบุวันที่และเวลาไทย"))?;
    let adjusted = if parsed.year() >= 2400 {
        let d = chrono::NaiveDate::from_ymd_opt(parsed.year() - 543, parsed.month(), parsed.day())
            .ok_or_else(|| AppError::bad_request("กรุณาระบุวันที่และเวลาไทย"))?;
        d.and_time(parsed.time())
    } else {
        parsed
    };
    Ok(adjusted.format("%Y-%m-%dT%H:%M:%S").to_string())
}

pub fn paper_time(value: &str) -> AppResult<String> {
    static TIME_RE: OnceLock<Regex> = OnceLock::new();
    let re = TIME_RE.get_or_init(|| Regex::new(r"^\d{2}:\d{2}(?::\d{2})?$").unwrap());
    if !re.is_match(value) {
        return Err(AppError::bad_request("กรุณาระบุเวลาออกบิลจากเอกสาร"));
    }
    let parsed = NaiveTime::parse_from_str(value, "%H:%M:%S")
        .or_else(|_| NaiveTime::parse_from_str(value, "%H:%M"))
        .map_err(|_| AppError::bad_request("เวลาออกบิลไม่ถูกต้อง"))?;
    Ok(parsed.format("%H:%M:%S").to_string())
}

pub fn target_key(target_type: &str, target_value: &str) -> String {
    match target_type {
        "customer" => target_value
            .trim()
            .parse::<i64>()
            .map(|n| n.to_string())
            .unwrap_or_default(),
        "family" | "location" => normalize_text(target_value).to_lowercase(),
        _ => String::new(),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct OwnerInfo {
    pub plate_key: String,
    pub plate: String,
    pub driver_name: String,
    pub vehicle_note: String,
    pub id: i64,
    pub name: String,
    pub family: String,
    pub aliases: String,
    pub location: String,
    pub phone: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PurchaseRateRule {
    pub id: i64,
    pub target_type: String,
    pub target_value: String,
    pub station_code: String,
    pub grade: String,
    pub starts_at: String,
    pub price: f64,
}

type Scope = (String, String, String, String);

pub struct PurchaseRates {
    starts: HashMap<Scope, Vec<String>>,
    rules: HashMap<Scope, Vec<PurchaseRateRule>>,
    owners: HashMap<String, OwnerInfo>,
}

impl PurchaseRates {
    pub fn load(db: &Connection) -> AppResult<Self> {
        let mut owners = HashMap::new();
        {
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
            for row in rows {
                let info = row?;
                owners.insert(info.plate_key.clone(), info);
            }
        }

        let mut starts: HashMap<Scope, Vec<String>> = HashMap::new();
        let mut rules: HashMap<Scope, Vec<PurchaseRateRule>> = HashMap::new();
        {
            let mut stmt = db.prepare(
                "SELECT id,target_type,target_value,station_code,grade,starts_at,price
                 FROM purchase_rates ORDER BY starts_at",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(PurchaseRateRule {
                    id: r.get(0)?,
                    target_type: r.get(1)?,
                    target_value: r.get(2)?,
                    station_code: r.get(3)?,
                    grade: r.get(4)?,
                    starts_at: r.get(5)?,
                    price: r.get(6)?,
                })
            })?;
            for row in rows {
                let rule = row?;
                let tk = if rule.target_type.is_empty() {
                    String::new()
                } else {
                    target_key(&rule.target_type, &rule.target_value)
                };
                let scope = (
                    rule.target_type.clone(),
                    tk,
                    rule.station_code.clone(),
                    rule.grade.clone(),
                );
                starts.entry(scope.clone()).or_default().push(rule.starts_at.clone());
                rules.entry(scope).or_default().push(rule);
            }
        }
        Ok(Self { starts, rules, owners })
    }

    pub fn owner_for(&self, plate: Option<&str>) -> Option<&OwnerInfo> {
        let key = plate_key(plate?);
        if key.is_empty() {
            None
        } else {
            self.owners.get(&key)
        }
    }

    pub fn resolve(
        &self,
        bill: &str,
        grade: &Value,
        day: &str,
        issued_at: Option<&str>,
        plate: Option<&str>,
    ) -> (Option<PurchaseRateRule>, &'static str) {
        let st = station_code(bill);
        let gr = grade_code(grade);
        let mut tiers: Vec<(String, String)> = Vec::new();
        if let Some(owner) = self.owner_for(plate) {
            tiers.push(("customer".to_string(), owner.id.to_string()));
            if !owner.family.is_empty() {
                tiers.push(("family".to_string(), normalize_text(&owner.family).to_lowercase()));
            }
            if !owner.location.is_empty() {
                tiers.push(("location".to_string(), normalize_text(&owner.location).to_lowercase()));
            }
        }
        tiers.push((String::new(), String::new()));

        let scopes_for = |tt: &str, tk: &str| -> [Option<Scope>; 4] {
            if gr.is_empty() {
                [
                    None,
                    Some((tt.to_string(), tk.to_string(), st.clone(), String::new())),
                    None,
                    Some((tt.to_string(), tk.to_string(), String::new(), String::new())),
                ]
            } else {
                [
                    Some((tt.to_string(), tk.to_string(), st.clone(), gr.clone())),
                    Some((tt.to_string(), tk.to_string(), st.clone(), String::new())),
                    Some((tt.to_string(), tk.to_string(), String::new(), gr.clone())),
                    Some((tt.to_string(), tk.to_string(), String::new(), String::new())),
                ]
            }
        };

        let at = |moment: &str| -> (Option<PurchaseRateRule>, &'static str) {
            for (tt, tk) in &tiers {
                let scopes = scopes_for(tt, tk);
                let mut winners: [Option<PurchaseRateRule>; 4] = [None, None, None, None];
                for (i, scope_opt) in scopes.iter().enumerate() {
                    if let Some(scope) = scope_opt {
                        if let Some(s_list) = self.starts.get(scope) {
                            let idx = s_list.partition_point(|s| s.as_str() <= moment);
                            if idx > 0 {
                                winners[i] = self.rules.get(scope).and_then(|r| r.get(idx - 1)).cloned();
                            }
                        }
                    }
                }
                let [both, by_station, by_grade, general] = winners;
                if both.is_none() && by_station.is_some() && by_grade.is_some() {
                    return (None, "ราคาเฉพาะสถานีกับเกรดทับกัน");
                }
                if let Some(w) = both.or(by_station).or(by_grade).or(general) {
                    return (Some(w), "");
                }
            }
            (None, "ยังไม่มีราคาที่มีผล")
        };

        if let Some(ts) = issued_at {
            if !ts.is_empty() {
                return at(ts);
            }
        }

        let start = format!("{day}T00:00:00");
        let end = format!("{day}T23:59:59");
        let result = at(&start);
        let mut changes = BTreeSet::new();
        for (tt, tk) in &tiers {
            for scope in scopes_for(tt, tk).into_iter().flatten() {
                if let Some(s_list) = self.starts.get(&scope) {
                    let lo = s_list.partition_point(|s| s.as_str() <= start.as_str());
                    let hi = s_list.partition_point(|s| s.as_str() <= end.as_str());
                    for m in &s_list[lo..hi] {
                        changes.insert(m.clone());
                    }
                }
            }
        }
        if changes.iter().any(|m| at(m) != result) {
            return (None, "รอเวลาออกบิล");
        }
        result
    }
}
