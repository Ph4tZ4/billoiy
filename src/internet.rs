use crate::error::{AppError, AppResult};
use flate2::read::GzDecoder;
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tar::Archive;

#[derive(Debug, Clone)]
struct InnerState {
    state: String,
    url: Option<String>,
    error: String,
    running_worker: bool,
}

#[derive(Clone)]
pub struct Internet {
    origin: String,
    data_dir: PathBuf,
    inner: Arc<Mutex<InnerState>>,
    child: Arc<Mutex<Option<Child>>>,
    stop_flag: Arc<AtomicBool>,
}

impl Internet {
    pub fn new(origin: impl Into<String>, data_dir: impl Into<PathBuf>) -> Self {
        Self {
            origin: origin.into(),
            data_dir: data_dir.into(),
            inner: Arc::new(Mutex::new(InnerState {
                state: "stopped".to_string(),
                url: None,
                error: String::new(),
                running_worker: false,
            })),
            child: Arc::new(Mutex::new(None)),
            stop_flag: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn status(&self) -> Value {
        let g = self.inner.lock().unwrap();
        json!({
            "state": g.state,
            "url": if g.state == "running" { g.url.clone() } else { None },
            "error": g.error,
        })
    }

    pub fn find_or_download_executable(&self) -> AppResult<PathBuf> {
        let bin_name = if cfg!(windows) {
            "cloudflared.exe"
        } else {
            "cloudflared"
        };
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let bundled = dir.join(bin_name);
                if bundled.is_file() {
                    return Ok(bundled);
                }
            }
        }
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join(bin_name);
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }
        let cached = self.data_dir.join("tools").join(bin_name);
        if cached.is_file() {
            return Ok(cached);
        }

        let arch = std::env::consts::ARCH;
        let asset_name = match std::env::consts::OS {
            "windows" => {
                if arch == "aarch64" {
                    "cloudflared-windows-arm64.exe"
                } else {
                    "cloudflared-windows-amd64.exe"
                }
            }
            "macos" => {
                if arch == "aarch64" {
                    "cloudflared-darwin-arm64.tgz"
                } else {
                    "cloudflared-darwin-amd64.tgz"
                }
            }
            "linux" => {
                if arch == "aarch64" {
                    "cloudflared-linux-arm64"
                } else {
                    "cloudflared-linux-amd64"
                }
            }
            _ => return Err(AppError::bad_request("ระบบนี้ไม่รองรับ cloudflared")),
        };

        let release: Value = ureq::get("https://api.github.com/repos/cloudflare/cloudflared/releases/latest")
            .set("User-Agent", "Cane2570")
            .set("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(30))
            .call()
            .map_err(|e| AppError::bad_request(format!("ดาวน์โหลดข้อมูล cloudflared ไม่สำเร็จ: {e}")))?
            .into_json()
            .map_err(|e| AppError::bad_request(e.to_string()))?;

        let asset = release["assets"]
            .as_array()
            .and_then(|arr| arr.iter().find(|a| a["name"].as_str() == Some(asset_name)))
            .ok_or_else(|| {
                AppError::bad_request(
                    "ไม่พบไฟล์ cloudflared ที่ตรวจสอบได้ กรุณาติดตั้ง cloudflared จาก Cloudflare",
                )
            })?;
        let digest = asset["digest"].as_str().unwrap_or("");
        let Some(expected_sha) = digest.strip_prefix("sha256:") else {
            return Err(AppError::bad_request(
                "ไม่พบไฟล์ cloudflared ที่ตรวจสอบได้ กรุณาติดตั้ง cloudflared จาก Cloudflare",
            ));
        };
        let dl_url = asset["browser_download_url"]
            .as_str()
            .ok_or_else(|| AppError::bad_request("ไม่พบลิงก์ดาวน์โหลด cloudflared"))?;

        let mut payload = Vec::new();
        ureq::get(dl_url)
            .set("User-Agent", "Cane2570")
            .timeout(Duration::from_secs(60))
            .call()
            .map_err(|e| AppError::bad_request(format!("ดาวน์โหลด cloudflared ไม่สำเร็จ: {e}")))?
            .into_reader()
            .read_to_end(&mut payload)?;

        let actual_sha = hex::encode(Sha256::digest(&payload));
        if actual_sha != expected_sha {
            return Err(AppError::bad_request("ตรวจสอบไฟล์ cloudflared ไม่ผ่าน"));
        }

        let bin_bytes = if asset_name.ends_with(".tgz") {
            let gz = GzDecoder::new(&payload[..]);
            let mut archive = Archive::new(gz);
            let mut found = None;
            for entry in archive.entries()? {
                let mut e = entry?;
                if e.path()?.file_name().and_then(|s| s.to_str()) == Some("cloudflared") {
                    let mut buf = Vec::new();
                    e.read_to_end(&mut buf)?;
                    found = Some(buf);
                    break;
                }
            }
            found.ok_or_else(|| AppError::bad_request("ไฟล์ cloudflared ไม่ถูกต้อง"))?
        } else {
            payload
        };

        if let Some(parent) = cached.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let temp = cached.with_extension("download");
        std::fs::write(&temp, &bin_bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o700))?;
        }
        std::fs::rename(&temp, &cached)?;
        Ok(cached)
    }

    pub fn start(&self) -> Value {
        {
            let mut g = self.inner.lock().unwrap();
            if g.state == "starting" || g.state == "running" || g.running_worker {
                return json!({
                    "state": g.state,
                    "url": if g.state == "running" { g.url.clone() } else { None },
                    "error": g.error,
                });
            }
            g.state = "starting".to_string();
            g.url = None;
            g.error.clear();
            g.running_worker = true;
        }
        self.stop_flag.store(false, Ordering::SeqCst);
        let me = self.clone();
        thread::spawn(move || me.run_worker());
        self.status()
    }

    fn run_worker(&self) {
        let res = self.run_tunnel_loop();
        if let Err(err) = res {
            if !self.stop_flag.load(Ordering::SeqCst) {
                let mut g = self.inner.lock().unwrap();
                g.state = "error".to_string();
                g.error = format!("เปิดการเชื่อมต่อไม่สำเร็จ: {err}");
            }
        }
        self.kill_child();
        let mut g = self.inner.lock().unwrap();
        if self.stop_flag.load(Ordering::SeqCst) {
            g.state = "stopped".to_string();
            g.url = None;
        }
        g.running_worker = false;
    }

    fn run_tunnel_loop(&self) -> AppResult<()> {
        let exe = self.find_or_download_executable()?;
        if self.stop_flag.load(Ordering::SeqCst) {
            return Ok(());
        }
        let folder = tempfile::Builder::new().prefix("cane-tunnel-").tempdir()?;
        let config_path = folder.path().join("config.yml");
        std::fs::write(&config_path, "{}\n")?;

        let mut cmd = Command::new(&exe);
        cmd.args([
            "tunnel",
            "--no-autoupdate",
            "--config",
            &config_path.to_string_lossy(),
            "--url",
            &self.origin,
            "--protocol",
            "http2",
        ])
        .current_dir(folder.path())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        for (k, _) in std::env::vars() {
            if k.starts_with("TUNNEL_") {
                cmd.env_remove(k);
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }

        let mut child = cmd.spawn()?;
        let stderr = child.stderr.take();
        let stdout = child.stdout.take();
        {
            let mut cg = self.child.lock().unwrap();
            *cg = Some(child);
        }

        let url_re = Regex::new(r"https://[a-z0-9-]+\.trycloudflare\.com").unwrap();
        let started = Instant::now();
        let inner = self.inner.clone();
        let stop_flag = self.stop_flag.clone();
        let child_ref = self.child.clone();

        // Watchdog thread for 75s startup timeout
        let inner_wd = inner.clone();
        let stop_wd = stop_flag.clone();
        let child_wd = child_ref.clone();
        thread::spawn(move || {
            while started.elapsed() < Duration::from_secs(75) {
                if stop_wd.load(Ordering::SeqCst) {
                    return;
                }
                if inner_wd.lock().unwrap().state != "starting" {
                    return;
                }
                thread::sleep(Duration::from_millis(250));
            }
            let mut g = inner_wd.lock().unwrap();
            if g.state == "starting" {
                g.state = "error".to_string();
                g.error = "เชื่อมต่อไม่สำเร็จภายในเวลาที่กำหนด กรุณาตรวจอินเทอร์เน็ตแล้วลองใหม่".to_string();
                drop(g);
                if let Some(ref mut ch) = *child_wd.lock().unwrap() {
                    let _ = ch.kill();
                }
            }
        });

        let parse_stream = |reader: Box<dyn Read + Send>, inner: Arc<Mutex<InnerState>>, re: Regex, stop: Arc<AtomicBool>| {
            let br = BufReader::new(reader);
            for line in br.lines().map_while(Result::ok) {
                if let Some(m) = re.find(&line) {
                    let mut g = inner.lock().unwrap();
                    g.url = Some(m.as_str().to_string());
                }
                if line.to_ascii_lowercase().contains("registered tunnel connection") {
                    let mut g = inner.lock().unwrap();
                    if g.url.is_some() {
                        g.state = "running".to_string();
                    }
                }
                if stop.load(Ordering::SeqCst) {
                    break;
                }
            }
        };

        let mut handles = Vec::new();
        if let Some(out) = stdout {
            let i = inner.clone();
            let r = url_re.clone();
            let s = stop_flag.clone();
            handles.push(thread::spawn(move || parse_stream(Box::new(out), i, r, s)));
        }
        if let Some(err) = stderr {
            let i = inner.clone();
            let r = url_re;
            let s = stop_flag.clone();
            handles.push(thread::spawn(move || parse_stream(Box::new(err), i, r, s)));
        }
        for h in handles {
            let _ = h.join();
        }
        if let Some(ref mut ch) = *self.child.lock().unwrap() {
            let _ = ch.wait();
        }
        if !self.stop_flag.load(Ordering::SeqCst) {
            let mut g = self.inner.lock().unwrap();
            if g.state != "error" {
                g.state = "error".to_string();
                g.error = "การเชื่อมต่อหยุดทำงาน กรุณากดเริ่มใหม่".to_string();
            }
        }
        let _ = Path::new(folder.path());
        Ok(())
    }

    fn kill_child(&self) {
        if let Some(mut ch) = self.child.lock().unwrap().take() {
            let _ = ch.kill();
            let _ = ch.wait();
        }
    }

    pub fn stop(&self) -> Value {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.kill_child();
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.inner.lock().unwrap().running_worker && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
        let mut g = self.inner.lock().unwrap();
        g.state = "stopped".to_string();
        g.url = None;
        json!({ "state": g.state, "url": Value::Null, "error": g.error })
    }
}
