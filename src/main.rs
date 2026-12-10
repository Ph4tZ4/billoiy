use cane2570::internet::Internet;
use cane2570::server::{create_router, create_state};
use cane2570::sharing::random_hex;
use clap::Parser;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Parser, Debug)]
#[command(name = "cane2570", about = "โปรแกรมงานอ้อย 2570 — Desktop (Windows/macOS/Linux) & Web Server")]
struct Args {
    /// เปิดในเบราว์เซอร์ของเครื่องแทนหน้าต่างโปรแกรม
    #[arg(long)]
    browser: bool,

    /// รันเป็น Web Server (ไม่เปิดหน้าต่าง Desktop หรือเบราว์เซอร์)
    #[arg(long)]
    web: bool,

    /// IP ที่ต้องการ bind (ค่าเริ่มต้น 0.0.0.0)
    #[arg(long, default_value = "0.0.0.0")]
    host: String,

    /// พอร์ต (0 = สุ่มพอร์ตว่างอัตโนมัติ)
    #[arg(long, default_value_t = 0)]
    port: u16,

    /// นำเข้าฐานข้อมูล Excel ก่อนเปิดโปรแกรม
    #[arg(long = "import-excel")]
    import_excel: Option<PathBuf>,

    /// วันเวลาที่สำนักงานส่งไฟล์ รูปแบบ YYYY-MM-DDTHH:MM (เวลาไทย)
    #[arg(long = "office-sent-at")]
    office_sent_at: Option<String>,

    /// นำเข้ารายการเดิมจากชีตสถานีด้วย
    #[arg(long = "include-entries")]
    include_entries: bool,

    /// เปิดดูข้อมูลจากอุปกรณ์ในเครือข่ายเดียวกัน
    #[arg(long)]
    share: bool,

    /// รหัสสำหรับอุปกรณ์ที่เปิดดูข้อมูล
    #[arg(long = "view-password")]
    view_password: Option<String>,
}

fn default_db_path() -> PathBuf {
    let dir = std::env::var_os("CANE_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".cane2570")
        });
    dir.join("cane.sqlite3")
}

fn main() {
    let args = Args::parse();
    if args.office_sent_at.is_some() && (args.import_excel.is_none() || args.include_entries) {
        eprintln!("--office-sent-at ใช้กับ --import-excel สำหรับไฟล์เต็มสะสม");
        std::process::exit(2);
    }

    let db_path = default_db_path();
    let data_dir = db_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let shared_lock = Arc::new(Mutex::new(()));

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("failed to start tokio runtime");

    // Start dedicated authenticated viewer server on loopback for Cloudflare Quick Tunnel.
    let viewer_state = create_state(db_path.clone(), true, Some(shared_lock.clone()), None)
        .unwrap_or_else(|e| {
            eprintln!("ไม่สามารถเปิดฐานข้อมูลได้: {e}");
            std::process::exit(1);
        });
    let viewer_router = create_router(viewer_state);
    let (viewer_port, viewer_shutdown_tx) = rt.block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind viewer listener");
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                viewer_router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
        });
        (port, tx)
    });

    let internet = Internet::new(format!("http://127.0.0.1:{viewer_port}"), data_dir);
    let main_state = create_state(
        db_path.clone(),
        false,
        Some(shared_lock),
        Some(internet.clone()),
    )
    .unwrap_or_else(|e| {
        eprintln!("ไม่สามารถเปิดฐานข้อมูลได้: {e}");
        std::process::exit(1);
    });

    if let Some(ref excel_path) = args.import_excel {
        let result = if let Some(ref sent_at) = args.office_sent_at {
            let name = excel_path
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "office.xlsx".to_string());
            main_state
                .office
                .preview(excel_path, &name, sent_at)
                .and_then(|draft| {
                    if let Some(tok) = draft["token"].as_str() {
                        main_state.office.commit(tok)
                    } else {
                        Ok(draft)
                    }
                })
        } else {
            main_state
                .ops
                .backup("before-cli-import")
                .and_then(|_| main_state.store.import_excel(excel_path, args.include_entries))
        };
        match result {
            Ok(val) => println!("{val}"),
            Err(err) => {
                eprintln!("{err}");
                std::process::exit(2);
            }
        }
    }

    if args.share {
        let pw = args
            .view_password
            .clone()
            .unwrap_or_else(|| random_hex(6));
        if let Err(err) = main_state.sharing.configure(true, Some(&pw)) {
            eprintln!("{err}");
            std::process::exit(2);
        }
        println!("รหัสสำหรับเปิดดูจากอุปกรณ์อื่น: {pw}");
    }

    let bind_addr = format!("{}:{}", args.host, args.port);
    let main_router = create_router(main_state);
    let (main_port, main_shutdown_tx) = rt.block_on(async {
        let listener = tokio::net::TcpListener::bind(&bind_addr)
            .await
            .unwrap_or_else(|e| {
                eprintln!("ไม่สามารถเปิดพอร์ต {bind_addr}: {e}");
                std::process::exit(1);
            });
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                main_router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
        });
        (port, tx)
    });

    let url = format!("http://127.0.0.1:{main_port}");
    println!("โปรแกรมงานอ้อย 2570 (Rust): {url}");

    if args.web || args.browser || !cfg!(feature = "desktop") {
        if args.browser {
            let _ = open::that(&url);
        }
        rt.block_on(async {
            let _ = tokio::signal::ctrl_c().await;
        });
    } else {
        #[cfg(feature = "desktop")]
        run_desktop_window(&url);
    }

    internet.stop();
    let _ = main_shutdown_tx.send(());
    let _ = viewer_shutdown_tx.send(());
}

#[cfg(feature = "desktop")]
fn run_desktop_window(url: &str) {
    use tao::dpi::LogicalSize;
    use tao::event::{Event, WindowEvent};
    use tao::event_loop::{ControlFlow, EventLoop};
    use tao::window::WindowBuilder;
    use wry::WebViewBuilder;

    let event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title("โปรแกรมงานอ้อย 2570")
        .with_inner_size(LogicalSize::new(1440.0, 920.0))
        .with_min_inner_size(LogicalSize::new(1000.0, 700.0))
        .build(&event_loop)
        .expect("failed to create desktop window");

    let downloads_dir = dirs::download_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));

    let builder = WebViewBuilder::new()
        .with_url(url)
        .with_download_started_handler(move |_uri, dest| {
            let fname = dest
                .file_name()
                .map(|n| n.to_os_string())
                .unwrap_or_else(|| "cane-report.xlsx".into());
            *dest = downloads_dir.join(fname);
            true
        });

    let _webview = builder.build(&window).expect("failed to create webview");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        if let Event::WindowEvent {
            event: WindowEvent::CloseRequested,
            ..
        } = event
        {
            *control_flow = ControlFlow::Exit;
        }
    });
}
