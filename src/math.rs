use crate::error::{AppError, AppResult};
use chrono::NaiveDate;
use regex::Regex;
use rust_decimal::prelude::ToPrimitive;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::Value;
use std::str::FromStr;
use std::sync::OnceLock;

pub const MAP: [usize; 9] = [0, 2, 5, 6, 9, 10, 11, 12, 13];
pub const HEADERS: [&str; 9] = [
    "Quota No.",
    "เลขที่บิลรับอ้อย",
    "วันที่",
    "เกรดอ้อย",
    "น้ำหนักอ้อยสุทธิ",
    "CCS",
    "ทะเบียนรถบรรทุก",
    "ราคาน้ำมันรวม",
    "จำนวนน้ำมัน(ลิตร)",
];

const THAI_MONTHS: [&str; 12] = [
    "ม.ค.",
    "ก.พ.",
    "มี.ค.",
    "เม.ย.",
    "พ.ค.",
    "มิ.ย.",
    "ก.ค.",
    "ส.ค.",
    "ก.ย.",
    "ต.ค.",
    "พ.ย.",
    "ธ.ค.",
];

pub fn numeric_str(value: &str) -> AppResult<Decimal> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(Decimal::ZERO);
    }
    Decimal::from_str(trimmed)
        .or_else(|_| Decimal::from_scientific(trimmed))
        .map_err(|_| AppError::bad_request("กรุณาใส่ตัวเลขที่ถูกต้อง"))
}

pub fn numeric_val(value: &Value) -> AppResult<Decimal> {
    match value {
        Value::Null => Ok(Decimal::ZERO),
        Value::Bool(b) => Ok(if *b { Decimal::ONE } else { Decimal::ZERO }),
        Value::Number(n) => {
            let s = n.to_string();
            numeric_str(&s)
        }
        Value::String(s) => numeric_str(s),
        _ => Err(AppError::bad_request("กรุณาใส่ตัวเลขที่ถูกต้อง")),
    }
}

pub fn numeric_f64(value: f64) -> AppResult<Decimal> {
    if !value.is_finite() {
        return Err(AppError::bad_request("กรุณาใส่ตัวเลขที่ถูกต้อง"));
    }
    Decimal::try_from(value).map_err(|_| AppError::bad_request("กรุณาใส่ตัวเลขที่ถูกต้อง"))
}

pub fn round_money_dec(value: Decimal) -> f64 {
    value
        .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
        .to_f64()
        .unwrap_or(0.0)
}

pub fn round_money_val(value: &Value) -> AppResult<f64> {
    Ok(round_money_dec(numeric_val(value)?))
}

pub fn amount(data: &[Value], price: f64, brake: f64) -> AppResult<f64> {
    let w = data.get(4).map(numeric_val).transpose()?.unwrap_or(Decimal::ZERO);
    let oil = data.get(7).map(numeric_val).transpose()?.unwrap_or(Decimal::ZERO);
    let p = numeric_f64(price)?;
    let b = numeric_f64(brake)?;
    Ok(round_money_dec(w * p - oil + b))
}

#[derive(Debug, Clone, Default)]
pub struct Profitability {
    pub factory_price: Option<f64>,
    pub factory_money: Option<f64>,
    pub profit: Option<f64>,
}

pub fn profitability(
    data: &[Value],
    price: f64,
    brake: f64,
    status: &str,
    base: f64,
    factor: f64,
) -> AppResult<Profitability> {
    let p = numeric_f64(price)?;
    if status != "OK" || p <= Decimal::ZERO {
        return Ok(Profitability::default());
    }
    let ccs = data.get(5).map(numeric_val).transpose()?.unwrap_or(Decimal::ZERO);
    let weight = data.get(4).map(numeric_val).transpose()?.unwrap_or(Decimal::ZERO);
    let rate = (ccs - Decimal::from(10)) * numeric_f64(factor)? + numeric_f64(base)?;
    let revenue = (rate * weight).round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
    let amt = Decimal::try_from(amount(data, price, brake)?)
        .map_err(|_| AppError::bad_request("กรุณาใส่ตัวเลขที่ถูกต้อง"))?;
    let profit = revenue - amt;
    Ok(Profitability {
        factory_price: rate.to_f64(),
        factory_money: revenue.to_f64(),
        profit: profit.to_f64(),
    })
}

pub fn factory_revenue(ccs: f64, weight: f64, base: f64, factor: f64) -> AppResult<f64> {
    let rate = (numeric_f64(ccs)? - Decimal::from(10)) * numeric_f64(factor)? + numeric_f64(base)?;
    Ok(round_money_dec(rate * numeric_f64(weight)?))
}

pub fn payout(weight: f64, price: f64, oil: f64, brake: f64) -> AppResult<f64> {
    Ok(round_money_dec(
        numeric_f64(weight)? * numeric_f64(price)? - numeric_f64(oil)? + numeric_f64(brake)?,
    ))
}

pub fn run_number(bill: &str) -> i64 {
    let tail = bill.split_once('/').map(|(_, r)| r).unwrap_or(bill);
    let digits: String = tail.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse::<i64>().unwrap_or(0)
}

/// Normalize Excel ISO dates and Thai Buddhist dates, never guess invalid dates.
pub fn bill_date(raw: Option<&str>) -> Option<String> {
    let value = raw?.trim();
    if value.is_empty() {
        return None;
    }
    if value.len() >= 10 {
        if let Some(prefix) = value.get(..10) {
            if let Ok(parsed) = NaiveDate::parse_from_str(prefix, "%Y-%m-%d") {
                let d = adjust_be_year(parsed)?;
                return Some(d.format("%Y-%m-%d").to_string());
            }
        }
    }
    static THAI_DATE_RE: OnceLock<Regex> = OnceLock::new();
    let re = THAI_DATE_RE.get_or_init(|| Regex::new(r"^(\d{1,2})\s+([^\s]+)\s+(\d{2,4})$").unwrap());
    if let Some(caps) = re.captures(value) {
        let day: u32 = caps[1].parse().ok()?;
        let month_idx = THAI_MONTHS.iter().position(|&m| m == &caps[2])?;
        let mut year: i32 = caps[3].parse().ok()?;
        if year < 100 {
            year += 2500;
        }
        if year >= 2400 {
            year -= 543;
        }
        let d = NaiveDate::from_ymd_opt(year, (month_idx + 1) as u32, day)?;
        return Some(d.format("%Y-%m-%d").to_string());
    }
    for fmt in ["%d/%m/%Y", "%d-%m-%Y"] {
        if let Ok(parsed) = NaiveDate::parse_from_str(value, fmt) {
            let d = adjust_be_year(parsed)?;
            return Some(d.format("%Y-%m-%d").to_string());
        }
    }
    None
}

fn adjust_be_year(d: NaiveDate) -> Option<NaiveDate> {
    use chrono::Datelike;
    if d.year() >= 2400 {
        NaiveDate::from_ymd_opt(d.year() - 543, d.month(), d.day())
    } else {
        Some(d)
    }
}

pub fn value_to_display_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        other => other.to_string(),
    }
}
