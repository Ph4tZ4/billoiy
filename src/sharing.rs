use crate::error::{AppError, AppResult};
use crate::store::Store;
use hmac::{Hmac, Mac};
use pbkdf2::pbkdf2_hmac;
use rand::Rng;
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{BTreeSet, HashMap};
use std::net::{IpAddr, Ipv4Addr, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

type HmacSha256 = Hmac<Sha256>;

pub const READ_APIS: &[&str] = &[
    "/api/token",
    "/api/state",
    "/api/dashboard",
    "/api/bill",
    "/api/dashboard/issues",
    "/api/detail",
    "/api/report",
    "/api/export",
];

pub const PUBLIC_ASSETS: &[&str] = &[
    "/style.css",
    "/app.js",
    "/dashboard.js",
    "/trend.js",
    "/operations.js",
    "/responsive.js",
    "/logo.png",
    "/logo-web.png",
    "/login.css",
];

const SALT_CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill(&mut buf[..]);
    hex::encode(buf)
}

/// Werkzeug-compatible PBKDF2-SHA256 hash so existing cane.sqlite3 passwords keep working.
pub fn generate_password_hash(password: &str) -> String {
    let mut rng = rand::thread_rng();
    let salt: String = (0..16)
        .map(|_| SALT_CHARS[rng.gen_range(0..SALT_CHARS.len())] as char)
        .collect();
    let mut dk = [0u8; 32];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), salt.as_bytes(), 1_000_000, &mut dk);
    format!("pbkdf2:sha256:1000000${salt}${}", hex::encode(dk))
}

pub fn check_password_hash(stored: &str, password: &str) -> bool {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 3 {
        return false;
    }
    let method_parts: Vec<&str> = parts[0].split(':').collect();
    if method_parts.len() != 3 || method_parts[0] != "pbkdf2" || method_parts[1] != "sha256" {
        return false;
    }
    let Ok(iters) = method_parts[2].parse::<u32>() else {
        return false;
    };
    let Ok(expected) = hex::decode(parts[2]) else {
        return false;
    };
    let mut actual = vec![0u8; expected.len()];
    pbkdf2_hmac::<Sha256>(password.as_bytes(), parts[1].as_bytes(), iters, &mut actual);
    constant_time_eq(&actual, &expected)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private() || v4.is_loopback() || v4.is_link_local(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

#[derive(Clone)]
pub struct Sharing {
    store: Store,
    secret: String,
    pub viewer_only: bool,
    attempts: Arc<Mutex<HashMap<String, Vec<Instant>>>>,
}

impl Sharing {
    pub fn new(store: Store, viewer_only: bool) -> AppResult<Self> {
        let secret = {
            let db = store.connect()?;
            db.execute(
                "INSERT OR IGNORE INTO metadata(key,value) VALUES('session_secret',?)",
                [random_hex(32)],
            )?;
            db.query_row("SELECT value FROM metadata WHERE key='session_secret'", [], |r| {
                r.get::<_, String>(0)
            })?
        };
        Ok(Self {
            store,
            secret,
            viewer_only,
            attempts: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    pub fn cookie_name(&self) -> &'static str {
        if self.viewer_only {
            "cane_internet_view"
        } else {
            "cane_session"
        }
    }

    pub fn settings(&self) -> AppResult<HashMap<String, String>> {
        let db = self.store.connect()?;
        let mut stmt = db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'share_%'")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let mut map = HashMap::new();
        for r in rows {
            let (k, v) = r?;
            map.insert(k, v);
        }
        Ok(map)
    }

    pub fn configure(&self, enabled: bool, password: Option<&str>) -> AppResult<()> {
        let current = self.settings()?;
        let pw = password.filter(|s| !s.is_empty());
        if enabled && pw.is_none() && !current.contains_key("share_password") {
            return Err(AppError::bad_request(
                "กรุณาตั้งรหัสเข้าใช้งานอย่างน้อย 8 ตัวอักษร",
            ));
        }
        if let Some(p) = pw {
            if p.chars().count() < 8 {
                return Err(AppError::bad_request(
                    "รหัสเข้าใช้งานต้องมีอย่างน้อย 8 ตัวอักษร",
                ));
            }
        }
        let db = self.store.connect()?;
        db.execute(
            "INSERT OR REPLACE INTO metadata VALUES('share_enabled',?)",
            [if enabled { "1" } else { "0" }],
        )?;
        if let Some(p) = pw {
            db.execute(
                "INSERT OR REPLACE INTO metadata VALUES('share_password',?)",
                [generate_password_hash(p)],
            )?;
        }
        db.execute(
            "INSERT OR REPLACE INTO metadata VALUES('share_revision',?)",
            [random_hex(16)],
        )?;
        Ok(())
    }

    pub fn sign_session(&self, revision: &str) -> String {
        let exp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
            + 3600;
        let payload = format!("{revision}.{exp}");
        let mut mac = HmacSha256::new_from_slice(self.secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        let sig = hex::encode(mac.finalize().into_bytes());
        format!("{payload}.{sig}")
    }

    pub fn verify_session(&self, cookie_value: &str, expected_revision: &str) -> bool {
        let parts: Vec<&str> = cookie_value.split('.').collect();
        if parts.len() != 3 {
            return false;
        }
        let (rev, exp_str, sig_hex) = (parts[0], parts[1], parts[2]);
        let Ok(exp) = exp_str.parse::<u64>() else {
            return false;
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if now > exp {
            return false;
        }
        let payload = format!("{rev}.{exp_str}");
        let mut mac = HmacSha256::new_from_slice(self.secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        let expected_sig = mac.finalize().into_bytes();
        let Ok(actual_sig) = hex::decode(sig_hex) else {
            return false;
        };
        constant_time_eq(&expected_sig, &actual_sig)
            && constant_time_eq(rev.as_bytes(), expected_revision.as_bytes())
    }

    pub fn login(&self, peer: &str, password: &str) -> AppResult<String> {
        let now = Instant::now();
        {
            let mut map = self.attempts.lock().map_err(|_| AppError::internal("lock"))?;
            let list = map.entry(peer.to_string()).or_default();
            list.retain(|t| now.duration_since(*t).as_secs() < 300);
            if list.len() >= 10 {
                return Err(AppError::bad_request(
                    "ลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอ 5 นาที",
                ));
            }
        }
        let config = self.settings()?;
        let ok = config
            .get("share_password")
            .map(|h| check_password_hash(h, password))
            .unwrap_or(false);
        if !ok {
            let mut map = self.attempts.lock().map_err(|_| AppError::internal("lock"))?;
            let list = map.entry(peer.to_string()).or_default();
            list.retain(|t| now.duration_since(*t).as_secs() < 300);
            list.push(now);
            return Err(AppError::bad_request("รหัสเข้าใช้งานไม่ถูกต้อง"));
        }
        {
            let mut map = self.attempts.lock().map_err(|_| AppError::internal("lock"))?;
            map.remove(peer);
        }
        let rev = config.get("share_revision").map(String::as_str).unwrap_or("");
        Ok(self.sign_session(rev))
    }

    pub fn info(&self, host_header: &str) -> AppResult<Value> {
        let config = self.settings()?;
        let mut addrs: BTreeSet<String> = BTreeSet::new();
        if let Ok(sock) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)) {
            if sock.connect(("192.0.2.1", 9)).is_ok() {
                if let Ok(local) = sock.local_addr() {
                    if !local.ip().is_loopback() {
                        addrs.insert(local.ip().to_string());
                    }
                }
            }
        }
        let port = host_header
            .rsplit_once(':')
            .map(|(_, p)| p)
            .filter(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
            .unwrap_or("80");
        let urls: Vec<String> = addrs
            .into_iter()
            .map(|a| format!("http://{a}:{port}"))
            .collect();
        Ok(json!({
            "enabled": config.get("share_enabled").map(String::as_str) == Some("1"),
            "configured": config.get("share_password").map(|s| !s.is_empty()).unwrap_or(false),
            "urls": urls,
        }))
    }
}

pub fn extract_cookie(cookie_header: Option<&str>, name: &str) -> Option<String> {
    let raw = cookie_header?;
    for part in raw.split(';') {
        if let Some((k, v)) = part.trim().split_once('=') {
            if k.trim() == name {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}
