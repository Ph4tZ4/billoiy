use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{header, Method, Request, StatusCode};
use cane2570::math::{amount, bill_date};
use cane2570::purchase::normalize_bill;
use cane2570::server::{create_router, create_state};
use cane2570::sharing::{check_password_hash, generate_password_hash};
use http_body_util::BodyExt;
use rust_xlsxwriter::Workbook;
use serde_json::{json, Value};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::Path;
use tempfile::tempdir;
use tower::ServiceExt;

fn make_sample_xlsx(path: &Path, rows: &[(&str, &str, &str, f64, f64, f64, &str, Option<f64>, Option<f64>)]) {
    let mut wb = Workbook::new();
    let ws = wb.add_worksheet();
    ws.set_name("DataBase").unwrap();
    let headers = [
        "โควตา", "ชื่อ", "เลขบิล", "โรงงาน", "สถานี", "วันที่", "เกรด",
        "รวม", "รถ", "สุทธิ", "CCS", "ทะเบียน", "น้ำมัน", "ลิตร",
    ];
    for (c, h) in headers.iter().enumerate() {
        ws.write_string(0, c as u16, *h).unwrap();
    }
    for (i, (bill, station, day, grade, weight, ccs, plate, oil, liters)) in rows.iter().enumerate() {
        let r = (i + 1) as u32;
        ws.write_number(r, 0, (101 + i) as f64).unwrap();
        ws.write_string(r, 1, "ชาวไร่").unwrap();
        ws.write_string(r, 2, *bill).unwrap();
        ws.write_string(r, 3, "โรงงาน").unwrap();
        ws.write_string(r, 4, *station).unwrap();
        ws.write_string(r, 5, *day).unwrap();
        ws.write_number(r, 6, *grade).unwrap();
        ws.write_number(r, 7, weight + 5.0).unwrap();
        ws.write_number(r, 8, 5.0).unwrap();
        ws.write_number(r, 9, *weight).unwrap();
        ws.write_number(r, 10, *ccs).unwrap();
        ws.write_string(r, 11, *plate).unwrap();
        if let Some(o) = oil {
            ws.write_number(r, 12, *o).unwrap();
        }
        if let Some(l) = liters {
            ws.write_number(r, 13, *l).unwrap();
        }
    }
    wb.save(path).unwrap();
}

async fn send_req(router: &axum::Router, req: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let resp = router.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, headers, bytes)
}

fn local_req(method: Method, uri: &str) -> axum::http::request::Builder {
    Request::builder()
        .method(method)
        .uri(uri)
        .header(header::HOST, "127.0.0.1:8080")
        .extension(ConnectInfo(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 55555)))
}

#[test]
fn test_math_dates_and_qr_normalization() {
    let data = vec![
        json!(0), json!(0), json!(0), json!(0), json!(1), json!(0), json!(0), json!(0), json!(0),
    ];
    assert_eq!(amount(&data, 1.005, 0.0).unwrap(), 1.01);
    assert_eq!(bill_date(Some("4 ธ.ค. 68")).as_deref(), Some("2025-12-04"));
    assert_eq!(bill_date(Some("2568-12-04")).as_deref(), Some("2025-12-04"));
    assert_eq!(bill_date(Some("04/12/2568")).as_deref(), Some("2025-12-04"));
    assert_eq!(bill_date(Some("วันนี้")), None);
    assert_eq!(
        normalize_bill("https://example.com/bill?a=1&n=cr123%2F10&b=2"),
        "CR123/10"
    );
    assert_eq!(normalize_bill("?n=a%2f99"), "A/99");
}

#[tokio::test]
async fn test_full_workflow_pricing_dashboard_and_reports() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cane.sqlite3");
    let xlsx = dir.path().join("office.xlsx");
    make_sample_xlsx(
        &xlsx,
        &[
            ("CR123/10", "สถานีหนึ่ง", "2026-10-01", 1.0, 15.0, 10.0, "ลย 11-5100", Some(100.0), Some(3.0)),
            ("CR000/2", "โรงงาน", "4 ธ.ค. 68", 2.0, 5.0, 12.0, "ลย 22-9999", None, None),
        ],
    );

    let state = create_state(db_path.clone(), false, None, None).unwrap();
    let token = state.token.clone();

    // Office preview + commit
    let preview = state.office.preview(&xlsx, "office.xlsx", "2026-10-01T18:00").unwrap();
    assert_eq!(preview["counts"]["added"], 2);
    let draft_token = preview["token"].as_str().unwrap().to_string();
    let committed = state.office.commit(&draft_token).unwrap();
    assert_eq!(committed["bills"], 2);

    // Duplicate file SHA-256 detected
    let dup = state.office.preview(&xlsx, "office.xlsx", "2026-10-01T18:00").unwrap();
    assert_eq!(dup["already_imported"], true);

    // Purchase rate precedence: general 1000, location 1050, family 1100, customer 1150
    let router = create_router(state.clone());

    // CSRF rejected without token
    let req = local_req(Method::POST, "/api/scan")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"bill":"CR123/10"}"#))
        .unwrap();
    let (status, _, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Add general rate 1000
    let req = local_req(Method::POST, "/api/purchase-rates")
        .header("X-App-Token", &token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"starts_at":"2025-01-01T00:00","price":1000}"#))
        .unwrap();
    let (status, _, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::OK);

    // Scan via QR URL + brake 20
    let req = local_req(Method::POST, "/api/scan")
        .header("X-App-Token", &token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"bill":"https://q.test/?n=cr123%2F10","brake":20}"#))
        .unwrap();
    let (status, _, body) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::OK);
    let scanned: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(scanned["bill"], "CR123/10");
    assert_eq!(scanned["amount"], 14920.0);
    let entry_id = scanned["id"].as_i64().unwrap();

    // Scan factory 000 bill -> station "รวมโรงงาน"
    let req = local_req(Method::POST, "/api/scan")
        .header("X-App-Token", &token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"bill":"CR000/2","brake":0}"#))
        .unwrap();
    let (status, _, body) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::OK);
    let f_scanned: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(f_scanned["station"], "รวมโรงงาน");

    // Quick filters on /api/state
    let (st, _, b) = send_req(&router, local_req(Method::GET, "/api/state?quick=unpaid").body(Body::empty()).unwrap()).await;
    assert_eq!(st, StatusCode::OK);
    let state_json: Value = serde_json::from_slice(&b).unwrap();
    assert_eq!(state_json["totals"]["count"], 2);
    assert_eq!(state_json["failed_count"], 0);
    let (st_att, _, b_att) = send_req(&router, local_req(Method::GET, "/api/state?quick=attention").body(Body::empty()).unwrap()).await;
    assert_eq!(st_att, StatusCode::OK);
    assert_eq!(serde_json::from_slice::<Value>(&b_att).unwrap()["totals"]["count"], 0);

    // Customer + vehicle binding + customer-tier rate 1150 reprices automatically
    let cust = state
        .ops
        .save_customer(None, "เสี่ยสมชาย", "บ้านสมชาย", "เสี่ยชาย", "อ.ด่านซ้าย", "", "")
        .unwrap();
    let cid = cust["customer"]["id"].as_i64().unwrap();
    state.ops.save_vehicle("ลย 11-5100", cid, "นายบี", "", false).unwrap();
    let r = state
        .ops
        .save_purchase_rate("", "", "2025-01-01T00:00", &json!(1150), "customer", &cid.to_string())
        .unwrap();
    assert_eq!(r["updated"], 1);

    let detail = state.ops.detail(entry_id).unwrap();
    assert_eq!(detail["entry"]["price"], 1150.0);
    assert_eq!(detail["entry"]["amount"], 17170.0);

    // Payment recording & protection against delete
    let req = local_req(Method::POST, "/api/payment")
        .header("X-App-Token", &token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"id": entry_id, "paid": true, "date": "2026-10-02", "expected_amount": 17170.0}).to_string()))
        .unwrap();
    let (status, _, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::OK);

    // Paid bill cannot be deleted
    let req = local_req(Method::POST, "/api/delete")
        .header("X-App-Token", &token)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({"id": entry_id}).to_string()))
        .unwrap();
    let (status, _, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Dashboard totals
    let (st, _, b) = send_req(&router, local_req(Method::GET, "/api/dashboard").body(Body::empty()).unwrap()).await;
    assert_eq!(st, StatusCode::OK);
    let dash: Value = serde_json::from_slice(&b).unwrap();
    assert_eq!(dash["totals"]["count"], 2);
    assert_eq!(dash["totals"]["weight"], 20.0);
    assert_eq!(dash["totals"]["paid_money"], 17170.0);

    // Excel report & CSV export & static assets
    let (st, _, xlsx_bytes) = send_req(&router, local_req(Method::GET, "/api/report").body(Body::empty()).unwrap()).await;
    assert_eq!(st, StatusCode::OK);
    assert!(xlsx_bytes.starts_with(b"PK"));

    let (st, _, csv_bytes) = send_req(&router, local_req(Method::GET, "/api/export").body(Body::empty()).unwrap()).await;
    assert_eq!(st, StatusCode::OK);
    let csv_str = String::from_utf8(csv_bytes).unwrap();
    assert!(csv_str.contains("CR123/10"));

    for asset in ["/", "/login", "/style.css", "/login.css", "/logo-web.png", "/app.js", "/dashboard.js", "/trend.js", "/operations.js", "/responsive.js"] {
        let (st, _, _) = send_req(&router, local_req(Method::GET, asset).body(Body::empty()).unwrap()).await;
        assert_eq!(st, StatusCode::OK, "asset failed: {asset}");
    }
}

#[tokio::test]
async fn test_viewer_sharing_security_and_password_hash() {
    let hash = generate_password_hash("secret1234");
    assert!(check_password_hash(&hash, "secret1234"));
    assert!(!check_password_hash(&hash, "wrongpass"));

    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cane.sqlite3");
    let state = create_state(db_path, true, None, None).unwrap();
    assert!(state.sharing.configure(true, Some("short")).is_err());
    state.sharing.configure(true, Some("cane-viewer-99")).unwrap();
    let router = create_router(state);

    // Unauthenticated viewer redirected to /login
    let req = Request::builder()
        .method(Method::GET)
        .uri("/")
        .header(header::HOST, "demo.trycloudflare.com")
        .extension(ConnectInfo(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 44444)))
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::SEE_OTHER);
    assert_eq!(headers[header::LOCATION], "/login");

    // Login with HTTPS proxy headers
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/login")
        .header(header::HOST, "127.0.0.1:9999")
        .header("X-Forwarded-Proto", "https")
        .header("X-Forwarded-Host", "demo.trycloudflare.com")
        .header(header::ORIGIN, "https://demo.trycloudflare.com")
        .header(header::CONTENT_TYPE, "application/json")
        .extension(ConnectInfo(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 44444)))
        .body(Body::from(r#"{"password":"cane-viewer-99"}"#))
        .unwrap();
    let (status, headers, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::OK);
    let set_cookie = headers[header::SET_COOKIE].to_str().unwrap().to_string();
    let cookie_pair = set_cookie.split(';').next().unwrap().to_string();

    // Authenticated GET /api/dashboard succeeds
    let req = Request::builder()
        .method(Method::GET)
        .uri("/api/dashboard")
        .header(header::COOKIE, &cookie_pair)
        .extension(ConnectInfo(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 44444)))
        .body(Body::empty())
        .unwrap();
    let (status, _, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::OK);

    // Authenticated POST /api/delete forbidden for viewer
    let req = Request::builder()
        .method(Method::POST)
        .uri("/api/delete")
        .header(header::COOKIE, &cookie_pair)
        .header(header::CONTENT_TYPE, "application/json")
        .extension(ConnectInfo(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 44444)))
        .body(Body::from(r#"{"id":1}"#))
        .unwrap();
    let (status, _, _) = send_req(&router, req).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn test_intraday_paper_time_fuel_hold_backup_restore_undo_and_bulk() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cane.sqlite3");
    let xlsx = dir.path().join("office.xlsx");
    make_sample_xlsx(
        &xlsx,
        &[
            ("CR041/1", "สถานี 4", "2026-10-05", 1.0, 10.0, 11.0, "ลย 10-0001", Some(200.0), Some(5.0)),
            ("CR041/2", "สถานี 4", "2026-10-05", 1.0, 8.0, 10.0, "ลย 10-0002", None, Some(10.0)),
        ],
    );

    let state = create_state(db_path.clone(), false, None, None).unwrap();
    // Intraday rate change on 2026-10-05: 900 at 00:00 -> 950 at 12:00
    state.ops.save_purchase_rate("", "", "2026-10-05T00:00", &json!(900), "", "").unwrap();
    state.ops.save_purchase_rate("", "", "2026-10-05T12:00", &json!(950), "", "").unwrap();

    let pv = state.office.preview(&xlsx, "office.xlsx", "2026-10-05T18:00").unwrap();
    state.office.commit(pv["token"].as_str().unwrap()).unwrap();

    // Bill 1 hits intraday ambiguity -> รอเวลาออกบิล
    let b1 = state.store.scan("CR041/1", 0.0, 0.0, true).unwrap();
    assert_eq!(b1["status"], "รอเวลาออกบิล");
    let b1_id = b1["id"].as_i64().unwrap();

    // Provide paper time 13:30 -> resolves to 950 and OK
    state.store.set_issued_time(b1_id, "13:30", Some("2026-10-05")).unwrap();
    let d1 = state.ops.detail(b1_id).unwrap();
    assert_eq!(d1["entry"]["status"], "OK");
    assert_eq!(d1["entry"]["price"], 950.0);
    assert_eq!(d1["entry"]["amount"], 9300.0);

    // Manual price override + clear back to automatic
    state.ops.change(b1_id, None, Some(&json!(50)), None, None, false, None, None, Some(&json!(1000)), Some("สายไกล"), false).unwrap();
    let d1m = state.ops.detail(b1_id).unwrap();
    assert_eq!(d1m["entry"]["price"], 1000.0);
    assert_eq!(d1m["entry"]["manual_note"], "สายไกล");
    state.ops.change(b1_id, None, Some(&json!(50)), None, None, false, None, None, None, None, true).unwrap();
    let d1c = state.ops.detail(b1_id).unwrap();
    assert_eq!(d1c["entry"]["price"], 950.0);

    // Bill 2 has liters > 0 but missing oil amount -> รอตรวจค่าน้ำมัน
    let b2 = state.store.scan("CR041/2", 0.0, 0.0, true).unwrap();
    assert_eq!(b2["status"], "รอตรวจค่าน้ำมัน");
    let b2_id = b2["id"].as_i64().unwrap();

    // Dashboard issues returns pending bill
    let pending = state.store.dashboard_issues("pending", "", "", "", "", "", 300).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["bill"], "CR041/2");

    // Failed scan + retry after office adds missing bill
    assert!(state.store.scan("CR041/99", 0.0, 10.0, true).is_err());
    state.ops.fail("CR041/99", "ไม่พบข้อมูลบิลในฐานข้อมูล", &json!(10)).unwrap();
    assert_eq!(state.ops.failed().unwrap().len(), 1);

    // Backup -> delete b2 -> undo_delete -> restore backup
    let bk = state.ops.backup("manual-test").unwrap();
    state.ops.change(b2_id, None, None, None, None, true, None, None, None, None, false).unwrap();
    assert_eq!(state.store.state("", "", 1, "newest", "").unwrap()["totals"]["count"], 1);
    let hist = state.ops.history().unwrap();
    let del_hist_id = hist.iter().find(|h| h["action"] == "delete").unwrap()["id"].as_i64().unwrap();
    state.ops.undo_delete(del_hist_id).unwrap();
    assert_eq!(state.store.state("", "", 1, "newest", "").unwrap()["totals"]["count"], 2);
    state.ops.restore(&bk).unwrap();
    assert_eq!(state.store.state("", "", 1, "newest", "").unwrap()["totals"]["count"], 2);

    // Legacy bulk price preview + stale signature guard + commit
    let dir2 = tempdir().unwrap();
    let state2 = create_state(dir2.path().join("legacy.sqlite3"), false, None, None).unwrap();
    state2.store.import_excel(&xlsx, false).unwrap();
    state2.store.scan("CR041/1", 800.0, 0.0, false).unwrap();
    let filters = std::collections::HashMap::new();
    let draft = state2.ops.bulk(&filters, &json!(920), &json!(15), false, None).unwrap();
    assert_eq!(draft["count"], 1);
    assert!(state2.ops.bulk(&filters, &json!(920), &json!(15), true, Some("bad-sig")).is_err());
    let done = state2.ops.bulk(&filters, &json!(920), &json!(15), true, draft["signature"].as_str()).unwrap();
    assert_eq!(done["after"], 9015.0);
}

