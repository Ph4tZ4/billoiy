use crate::error::{AppError, AppResult};
use crate::internet::Internet;
use crate::math::numeric_val;
use crate::office::OfficeImports;
use crate::operations::Operations;
use crate::sharing::{extract_cookie, is_private_ip, random_hex, Sharing, PUBLIC_ASSETS, READ_APIS};
use crate::store::Store;
use axum::body::Body;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Multipart, Query, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE, COOKIE, HOST, ORIGIN, SET_COOKIE};
use axum::http::{HeaderValue, Method};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use rust_decimal::prelude::ToPrimitive;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Instant;

// Embed all frontend assets directly into the binary for zero-dependency deployment on all OSes.
const ASSET_INDEX: &[u8] = include_bytes!("../app/static/index.html");
const ASSET_LOGIN: &[u8] = include_bytes!("../app/static/login.html");
const ASSET_STYLE: &[u8] = include_bytes!("../app/static/style.css");
const ASSET_LOGIN_CSS: &[u8] = include_bytes!("../app/static/login.css");
const ASSET_APP_JS: &[u8] = include_bytes!("../app/static/app.js");
const ASSET_DASHBOARD_JS: &[u8] = include_bytes!("../app/static/dashboard.js");
const ASSET_TREND_JS: &[u8] = include_bytes!("../app/static/trend.js");
const ASSET_OPERATIONS_JS: &[u8] = include_bytes!("../app/static/operations.js");
const ASSET_RESPONSIVE_JS: &[u8] = include_bytes!("../app/static/responsive.js");
const ASSET_LOGO_PNG: &[u8] = include_bytes!("../app/static/logo.png");
const ASSET_LOGO_WEB_PNG: &[u8] = include_bytes!("../app/static/logo-web.png");

#[derive(Clone)]
pub struct AppState {
    pub store: Store,
    pub ops: Operations,
    pub office: OfficeImports,
    pub sharing: Sharing,
    pub internet: Option<Internet>,
    pub token: String,
    pub viewer_only: bool,
    pub request_lock: Arc<Mutex<()>>,
}

#[derive(Clone, Copy)]
struct ViewOnlyFlag(bool);

pub fn create_state(
    db_path: PathBuf,
    viewer_only: bool,
    request_lock: Option<Arc<Mutex<()>>>,
    internet: Option<Internet>,
) -> AppResult<AppState> {
    let store = Store::new(db_path, true)?;
    let ops = Operations::new(store.clone())?;
    let office = OfficeImports::new(store.clone(), ops.clone());
    let sharing = Sharing::new(store.clone(), viewer_only)?;
    Ok(AppState {
        store,
        ops,
        office,
        sharing,
        internet,
        token: random_hex(24),
        viewer_only,
        request_lock: request_lock.unwrap_or_else(|| Arc::new(Mutex::new(()))),
    })
}

pub fn create_router(state: AppState) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/login", get(serve_login))
        .route("/style.css", get(|| static_asset(ASSET_STYLE, "text/css; charset=utf-8")))
        .route("/login.css", get(|| static_asset(ASSET_LOGIN_CSS, "text/css; charset=utf-8")))
        .route("/app.js", get(|| static_asset(ASSET_APP_JS, "application/javascript; charset=utf-8")))
        .route("/dashboard.js", get(|| static_asset(ASSET_DASHBOARD_JS, "application/javascript; charset=utf-8")))
        .route("/trend.js", get(|| static_asset(ASSET_TREND_JS, "application/javascript; charset=utf-8")))
        .route("/operations.js", get(|| static_asset(ASSET_OPERATIONS_JS, "application/javascript; charset=utf-8")))
        .route("/responsive.js", get(|| static_asset(ASSET_RESPONSIVE_JS, "application/javascript; charset=utf-8")))
        .route("/logo.png", get(|| static_asset(ASSET_LOGO_PNG, "image/png")))
        .route("/logo-web.png", get(|| static_asset(ASSET_LOGO_WEB_PNG, "image/png")))
        .route("/api/token", get(api_token))
        .route("/api/state", get(api_state))
        .route("/api/dashboard", get(api_dashboard))
        .route("/api/dashboard/issues", get(api_dashboard_issues))
        .route("/api/bill", get(api_bill))
        .route("/api/scan", post(api_scan))
        .route("/api/import", post(api_import_commit))
        .route(
            "/api/import/preview",
            get(api_import_details)
                .post(api_import_preview)
                .layer(DefaultBodyLimit::max(200 * 1024 * 1024)),
        )
        .route("/api/update", post(api_update))
        .route("/api/delete", post(api_delete))
        .route("/api/recheck", post(api_recheck))
        .route("/api/operations", get(api_operations))
        .route("/api/backup", post(api_backup))
        .route("/api/backup/download", get(api_backup_download))
        .route("/api/restore", post(api_restore))
        .route("/api/rates", post(api_rates))
        .route("/api/purchase-rates", get(api_purchase_rates_get).post(api_purchase_rates_post))
        .route("/api/purchase-rates/delete", post(api_purchase_rates_delete))
        .route("/api/customers", get(api_customers_get).post(api_customers_post))
        .route("/api/customers/delete", post(api_customers_delete))
        .route("/api/vehicles", post(api_vehicles_post))
        .route("/api/vehicles/delete", post(api_vehicles_delete))
        .route("/api/entries/issued-time", post(api_issued_time))
        .route("/api/detail", get(api_detail))
        .route("/api/payment", post(api_payment))
        .route("/api/undo-delete", post(api_undo_delete))
        .route("/api/failed/retry", post(api_failed_retry))
        .route("/api/bulk-price", post(api_bulk_price))
        .route("/api/report", get(api_report))
        .route("/api/export", get(api_export))
        .route("/api/login", post(api_login))
        .route("/api/sharing", get(api_sharing_get).post(api_sharing_post))
        .route("/api/internet/start", post(api_internet_start))
        .route("/api/internet/stop", post(api_internet_stop))
        .layer(middleware::from_fn_with_state(state.clone(), guard_middleware))
        .with_state(state)
}

async fn static_asset(bytes: &'static [u8], content_type: &'static str) -> Response {
    ([(CONTENT_TYPE, content_type)], bytes).into_response()
}

async fn serve_index() -> Response {
    ([(CONTENT_TYPE, "text/html; charset=utf-8")], ASSET_INDEX).into_response()
}

async fn serve_login() -> Response {
    ([(CONTENT_TYPE, "text/html; charset=utf-8")], ASSET_LOGIN).into_response()
}

fn peer_ip_from_req(req: &Request) -> IpAddr {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ci| ci.0.ip())
        .unwrap_or(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST))
}

async fn guard_middleware(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path().to_string();
    let method = req.method().clone();
    let peer = peer_ip_from_req(&req);
    let view_only = state.viewer_only || !peer.is_loopback();
    req.extensions_mut().insert(ViewOnlyFlag(view_only));

    if !view_only {
        if let Some(host) = req.headers().get(HOST).and_then(|v| v.to_str().ok()) {
            let host_only = host
                .strip_prefix('[')
                .and_then(|s| s.split(']').next())
                .map(|s| format!("[{s}]"))
                .unwrap_or_else(|| host.split(':').next().unwrap_or("").to_string());
            if !matches!(host_only.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
                return AppError::forbidden("เปิดโปรแกรมบนเครื่องนี้ด้วย localhost").into_response();
            }
        }
    } else {
        let config = match state.sharing.settings() {
            Ok(c) => c,
            Err(e) => return e.into_response(),
        };
        if config.get("share_enabled").map(String::as_str) != Some("1") {
            return AppError::forbidden("ยังไม่ได้เปิดให้ดูข้อมูลจากอุปกรณ์อื่น").into_response();
        }
        if !state.viewer_only && !is_private_ip(peer) {
            return AppError::forbidden("โหมดนี้รองรับเครือข่ายส่วนตัวเท่านั้น").into_response();
        }
        let is_public = PUBLIC_ASSETS.contains(&path.as_str()) || path == "/login" || path == "/api/login";
        if !is_public {
            let cookie_hdr = req.headers().get(COOKIE).and_then(|v| v.to_str().ok());
            let rev = config.get("share_revision").map(String::as_str).unwrap_or("");
            let authed = extract_cookie(cookie_hdr, state.sharing.cookie_name())
                .map(|v| state.sharing.verify_session(&v, rev))
                .unwrap_or(false);
            if !authed {
                if path == "/" {
                    return Redirect::to("/login").into_response();
                }
                return AppError::unauthorized("กรุณาเข้าสู่ระบบเพื่อดูข้อมูล").into_response();
            }
            if !(method == Method::GET && (path == "/" || READ_APIS.contains(&path.as_str()))) {
                return AppError::forbidden("อุปกรณ์นี้เปิดดูข้อมูลได้เท่านั้น").into_response();
            }
        }
    }

    if method == Method::POST && path != "/api/login" {
        let supplied = req
            .headers()
            .get("X-App-Token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if supplied != state.token {
            return AppError::forbidden("คำขอไม่ได้รับอนุญาต").into_response();
        }
    }

    let mut resp = next.run(req).await;
    if path.starts_with("/api/") || path == "/" || path == "/login" {
        resp.headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    resp
}

fn with_lock<T>(state: &AppState, f: impl FnOnce() -> AppResult<T>) -> AppResult<T> {
    let _guard = state
        .request_lock
        .lock()
        .map_err(|_| AppError::internal("request lock poisoned"))?;
    f()
}

async fn api_token(State(state): State<AppState>, req: Request<Body>) -> Json<Value> {
    let view_only = req
        .extensions()
        .get::<ViewOnlyFlag>()
        .map(|f| f.0)
        .unwrap_or(state.viewer_only);
    Json(json!({
        "token": if view_only { Value::Null } else { json!(state.token) },
        "view_only": view_only,
    }))
}

async fn api_state(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Json<Value>> {
    let station = q.get("station").cloned().unwrap_or_default();
    let search = q.get("search").cloned().unwrap_or_default();
    let page = q.get("page").and_then(|p| p.parse::<i64>().ok()).unwrap_or(1);
    let order = q.get("order").cloned().unwrap_or_else(|| "newest".to_string());
    let quick = q.get("quick").cloned().unwrap_or_default();
    let res = with_lock(&state, || state.store.state(&station, &search, page, &order, &quick))?;
    Ok(Json(res))
}

async fn api_dashboard(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Json<Value>> {
    let get = |k: &str| q.get(k).map(String::as_str).unwrap_or("");
    let res = with_lock(&state, || {
        state.store.dashboard(
            get("station"),
            get("start"),
            get("end"),
            get("status"),
            get("grade"),
        )
    })?;
    Ok(Json(res))
}

async fn api_dashboard_issues(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Json<Value>> {
    let get = |k: &str| q.get(k).map(String::as_str).unwrap_or("");
    let items = with_lock(&state, || {
        state.store.dashboard_issues(
            get("issue"),
            get("station"),
            get("start"),
            get("end"),
            get("status"),
            get("grade"),
            300,
        )
    })?;
    Ok(Json(json!({ "items": items })))
}

async fn api_bill(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Json<Value>> {
    let bill = q.get("bill").map(String::as_str).unwrap_or("");
    let res = with_lock(&state, || state.store.bill_preview(bill))?;
    Ok(Json(res))
}

async fn api_scan(State(state): State<AppState>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    let started = Instant::now();
    let bill = body["bill"].as_str().unwrap_or("").to_string();
    let brake_val = body.get("brake").cloned().unwrap_or(json!(0));
    let res = with_lock(&state, || {
        let brake_f = numeric_val(&brake_val)
            .and_then(|d| d.to_f64().ok_or_else(|| AppError::bad_request("กรุณาใส่ตัวเลขที่ถูกต้อง")))
            .map_err(|e| {
                let _ = state.ops.fail(&bill, e.message(), &brake_val);
                e
            })?;
        match state.store.scan(&bill, 0.0, brake_f, true) {
            Ok(mut v) => {
                let ms = (started.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
                v["ms"] = json!(ms);
                Ok(v)
            }
            Err(e) => {
                let _ = state.ops.fail(&bill, e.message(), &brake_val);
                Err(e)
            }
        }
    })?;
    Ok(Json(res))
}

async fn api_import_details(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Json<Value>> {
    let token = q.get("token").map(String::as_str).unwrap_or("");
    let kind = q.get("kind").map(String::as_str).unwrap_or("added");
    let page = q.get("page").and_then(|p| p.parse::<usize>().ok()).unwrap_or(1);
    let res = with_lock(&state, || state.office.details(token, kind, page))?;
    Ok(Json(res))
}

async fn api_import_preview(
    State(state): State<AppState>,
    mut multipart: Multipart,
) -> AppResult<Json<Value>> {
    let mut file_name: Option<String> = None;
    let mut file_bytes: Option<Vec<u8>> = None;
    let mut sent_at = String::new();

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::bad_request(e.to_string()))?
    {
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            file_name = field.file_name().map(String::from);
            file_bytes = Some(
                field
                    .bytes()
                    .await
                    .map_err(|e| AppError::bad_request(e.to_string()))?
                    .to_vec(),
            );
        } else if name == "sent_at" {
            sent_at = field.text().await.unwrap_or_default();
        }
    }

    let raw_name = file_name.ok_or_else(|| AppError::bad_request("กรุณาเลือกไฟล์ .xlsx"))?;
    if !raw_name.to_lowercase().ends_with(".xlsx") {
        return Err(AppError::bad_request("กรุณาเลือกไฟล์ .xlsx"));
    }
    let clean_name = raw_name
        .replace('\\', "/")
        .rsplit('/')
        .next()
        .unwrap_or("office.xlsx")
        .to_string();
    let bytes = file_bytes.ok_or_else(|| AppError::bad_request("กรุณาเลือกไฟล์ .xlsx"))?;
    let dir = tempfile::tempdir()?;
    let tmp_path = dir.path().join("office.xlsx");
    std::fs::write(&tmp_path, bytes)?;

    let res = with_lock(&state, || state.office.preview(&tmp_path, &clean_name, &sent_at))?;
    Ok(Json(res))
}

async fn api_import_commit(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let token = body["token"]
        .as_str()
        .ok_or_else(|| AppError::bad_request("กรุณาตรวจผลต่างของไฟล์ก่อนยืนยัน"))?;
    let res = with_lock(&state, || state.office.commit(token))?;
    Ok(Json(res))
}

async fn api_update(State(state): State<AppState>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    let clear = body["clear_manual_price"].as_bool().unwrap_or(false);
    with_lock(&state, || {
        state.ops.change(
            id,
            body.get("price"),
            body.get("brake"),
            None,
            None,
            false,
            None,
            None,
            body.get("manual_price"),
            body.get("manual_note").and_then(Value::as_str),
            clear,
        )
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_delete(State(state): State<AppState>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    with_lock(&state, || {
        state.ops.change(id, None, None, None, None, true, None, None, None, None, false)
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_recheck(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let updated = with_lock(&state, || {
        state.ops.backup("before-recheck")?;
        let u = state.store.recheck()?;
        let db = state.store.connect()?;
        Store::audit(&db, None, "recheck", None, Some(&json!({ "updated": u })))?;
        Ok(u)
    })?;
    Ok(Json(json!({ "updated": updated })))
}

async fn api_operations(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let res = with_lock(&state, || {
        Ok(json!({
            "backups": state.ops.backups()?,
            "rates": state.ops.rates()?,
            "failed": state.ops.failed()?,
            "history": state.ops.history()?,
        }))
    })?;
    Ok(Json(res))
}

async fn api_backup(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let name = with_lock(&state, || state.ops.backup("manual"))?;
    Ok(Json(json!({ "name": name })))
}

async fn api_backup_download(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let name = q.get("name").map(String::as_str).unwrap_or("");
    let path = with_lock(&state, || state.ops.backup_path(name))?;
    let bytes = std::fs::read(&path)?;
    let disp = format!("attachment; filename=\"{name}\"");
    Ok((
        [
            (CONTENT_TYPE, "application/x-sqlite3".to_string()),
            (CONTENT_DISPOSITION, disp),
        ],
        bytes,
    )
        .into_response())
}

async fn api_restore(State(state): State<AppState>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    let name = body["name"]
        .as_str()
        .ok_or_else(|| AppError::bad_request("กรุณาระบุชื่อไฟล์สำรอง"))?;
    with_lock(&state, || {
        state.ops.restore(name)?;
        state.office.clear_drafts();
        Ok(())
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_rates(State(state): State<AppState>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    let season = body["season"].as_str().unwrap_or("");
    let start = body["start"].as_str().unwrap_or("");
    with_lock(&state, || {
        state.ops.save_rate(season, start, &body["base"], &body["factor"])
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_purchase_rates_get(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let res = with_lock(&state, || state.ops.purchase_rates())?;
    Ok(Json(res))
}

async fn api_purchase_rates_post(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let st = body["station_code"].as_str().unwrap_or("");
    let gr = json_str_or_num(&body["grade"]);
    let starts = body["starts_at"].as_str().unwrap_or("");
    let tt = body["target_type"].as_str().unwrap_or("");
    let tv = json_str_or_num(&body["target_value"]);
    let res = with_lock(&state, || {
        state.ops.save_purchase_rate(st, &gr, starts, &body["price"], tt, &tv)
    })?;
    Ok(Json(res))
}

async fn api_purchase_rates_delete(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    let res = with_lock(&state, || state.ops.delete_purchase_rate(id))?;
    Ok(Json(res))
}

async fn api_customers_get(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let res = with_lock(&state, || state.ops.customers())?;
    Ok(Json(res))
}

async fn api_customers_post(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let cid = body.get("id").and_then(|v| if v.is_null() { None } else { json_i64(v).ok() });
    let s = |k: &str| body.get(k).and_then(Value::as_str).unwrap_or("");
    let res = with_lock(&state, || {
        state.ops.save_customer(cid, s("name"), s("family"), s("aliases"), s("location"), s("phone"), s("note"))
    })?;
    Ok(Json(res))
}

async fn api_customers_delete(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    let res = with_lock(&state, || state.ops.delete_customer(id))?;
    Ok(Json(res))
}

async fn api_vehicles_post(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let plate = body["plate"].as_str().unwrap_or("");
    let cid = json_i64(&body["customer_id"])?;
    let driver = body["driver_name"].as_str().unwrap_or("");
    let note = body["note"].as_str().unwrap_or("");
    let allow = body["allow_reassign"].as_bool().unwrap_or(false);
    let res = with_lock(&state, || state.ops.save_vehicle(plate, cid, driver, note, allow))?;
    Ok(Json(res))
}

async fn api_vehicles_delete(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let plate = body["plate"].as_str().unwrap_or("");
    let res = with_lock(&state, || state.ops.delete_vehicle(plate))?;
    Ok(Json(res))
}

async fn api_issued_time(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    let time = body["time"].as_str().unwrap_or("");
    let bill_date = body.get("bill_date").and_then(Value::as_str);
    let res = with_lock(&state, || {
        state.store.set_issued_time(id, time, bill_date)?;
        state.ops.detail(id)
    })?;
    Ok(Json(res))
}

async fn api_detail(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Json<Value>> {
    let id = q
        .get("id")
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or_else(|| AppError::bad_request("ไม่พบรายการ"))?;
    let res = with_lock(&state, || state.ops.detail(id))?;
    Ok(Json(res))
}

async fn api_payment(State(state): State<AppState>, Json(body): Json<Value>) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    let paid = body["paid"]
        .as_bool()
        .ok_or_else(|| AppError::bad_request("กรุณาระบุสถานะการจ่าย"))?;
    let date = body.get("date").and_then(Value::as_str);
    with_lock(&state, || {
        state.ops.change(
            id,
            None,
            None,
            Some(paid),
            date,
            false,
            body.get("expected_amount"),
            body.get("verified_amount"),
            None,
            None,
            false,
        )
    })?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_undo_delete(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    with_lock(&state, || state.ops.undo_delete(id))?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_failed_retry(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let id = json_i64(&body["id"])?;
    let res = with_lock(&state, || state.ops.retry_failed(id))?;
    Ok(Json(res))
}

async fn api_bulk_price(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let mut filters = HashMap::new();
    if let Some(obj) = body.get("filters").and_then(Value::as_object) {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                filters.insert(k.clone(), s.to_string());
            }
        }
    }
    let commit = body["commit"].as_bool().unwrap_or(false);
    let sig = body.get("signature").and_then(Value::as_str);
    let res = with_lock(&state, || {
        state.ops.bulk(&filters, &body["price"], &body["brake"], commit, sig)
    })?;
    Ok(Json(res))
}

async fn api_report(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let bytes = with_lock(&state, || state.ops.build_excel_report(&q))?;
    Ok((
        [
            (
                CONTENT_TYPE,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ),
            (CONTENT_DISPOSITION, "attachment; filename=\"cane-report.xlsx\""),
        ],
        bytes,
    )
        .into_response())
}

async fn api_export(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let station = q.get("station").map(String::as_str).unwrap_or("");
    let bytes = with_lock(&state, || state.ops.build_csv_export(station))?;
    Ok((
        [
            (CONTENT_TYPE, "text/csv; charset=utf-8"),
            (CONTENT_DISPOSITION, "attachment; filename=\"cane-entries.csv\""),
        ],
        bytes,
    )
        .into_response())
}

async fn api_login(State(state): State<AppState>, req: Request<Body>) -> AppResult<Response> {
    let peer_ip = peer_ip_from_req(&req).to_string();
    let peer = if state.viewer_only {
        req.headers()
            .get("CF-Connecting-IP")
            .and_then(|v| v.to_str().ok())
            .map(String::from)
            .unwrap_or(peer_ip)
    } else {
        peer_ip
    };

    if let Some(origin) = req.headers().get(ORIGIN).and_then(|v| v.to_str().ok()) {
        let proto = if state.viewer_only {
            req.headers()
                .get("X-Forwarded-Proto")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("http")
        } else {
            "http"
        };
        let host = if state.viewer_only {
            req.headers()
                .get("X-Forwarded-Host")
                .or_else(|| req.headers().get(HOST))
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
        } else {
            req.headers().get(HOST).and_then(|v| v.to_str().ok()).unwrap_or("")
        };
        let expected = format!("{proto}://{host}");
        if origin != expected {
            return Err(AppError::forbidden("คำขอเข้าสู่ระบบไม่ถูกต้อง"));
        }
    }

    let bytes = axum::body::to_bytes(req.into_body(), 1024 * 64)
        .await
        .map_err(|_| AppError::bad_request("คำขอไม่ถูกต้อง"))?;
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(json!({}));
    let password = body["password"].as_str().unwrap_or("");
    let signed = with_lock(&state, || state.sharing.login(&peer, password))?;
    let secure = if state.viewer_only { "; Secure" } else { "" };
    let cookie = format!(
        "{}={signed}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600{secure}",
        state.sharing.cookie_name()
    );
    let mut resp = Json(json!({ "ok": true })).into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| AppError::internal(e.to_string()))?,
    );
    Ok(resp)
}

async fn api_sharing_get(State(state): State<AppState>, req: Request<Body>) -> AppResult<Json<Value>> {
    let host = req.headers().get(HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let res = with_lock(&state, || {
        let mut info = state.sharing.info(host)?;
        info["internet"] = state
            .internet
            .as_ref()
            .map(Internet::status)
            .unwrap_or_else(|| json!({ "state": "unavailable", "url": Value::Null, "error": "" }));
        Ok(info)
    })?;
    Ok(Json(res))
}

async fn api_sharing_post(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> AppResult<Json<Value>> {
    let host = headers.get(HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    let enabled = body["enabled"].as_bool().unwrap_or(false);
    let pw = body.get("password").and_then(Value::as_str);
    let res = with_lock(&state, || {
        state.sharing.configure(enabled, pw)?;
        if !enabled {
            if let Some(ref net) = state.internet {
                net.stop();
            }
        }
        let mut info = state.sharing.info(host)?;
        info["internet"] = state
            .internet
            .as_ref()
            .map(Internet::status)
            .unwrap_or_else(|| json!({ "state": "unavailable", "url": Value::Null, "error": "" }));
        Ok(info)
    })?;
    Ok(Json(res))
}

async fn api_internet_start(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let res = with_lock(&state, || {
        if state.sharing.settings()?.get("share_enabled").map(String::as_str) != Some("1") {
            return Err(AppError::bad_request("กรุณาเปิดการเชื่อมต่อและตั้งรหัสก่อน"));
        }
        let net = state
            .internet
            .as_ref()
            .ok_or_else(|| AppError::bad_request("กรุณาเปิดโปรแกรมผ่านแอปหลัก"))?;
        Ok(net.start())
    })?;
    Ok(Json(res))
}

async fn api_internet_stop(State(state): State<AppState>) -> AppResult<Json<Value>> {
    let res = with_lock(&state, || {
        let net = state
            .internet
            .as_ref()
            .ok_or_else(|| AppError::bad_request("ไม่พบการเชื่อมต่อ"))?;
        Ok(net.stop())
    })?;
    Ok(Json(res))
}

fn json_i64(v: &Value) -> AppResult<i64> {
    if let Some(n) = v.as_i64() {
        return Ok(n);
    }
    if let Some(s) = v.as_str() {
        if let Ok(n) = s.trim().parse::<i64>() {
            return Ok(n);
        }
    }
    Err(AppError::bad_request("รหัสรายการไม่ถูกต้อง"))
}

fn json_str_or_num(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}
