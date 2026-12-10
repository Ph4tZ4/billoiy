import argparse
import threading
import webbrowser
from pathlib import Path
from werkzeug.serving import make_server
from app.server import create_app

def main():
    parser = argparse.ArgumentParser(description='โปรแกรมงานอ้อย 2570')
    parser.add_argument('--browser',action='store_true',help='เปิดในเบราว์เซอร์แทนหน้าต่างโปรแกรม')
    parser.add_argument('--import-excel',type=Path,help='นำเข้าฐานข้อมูล Excel ก่อนเปิดโปรแกรม')
    parser.add_argument('--office-sent-at',help='วันเวลาที่สำนักงานส่งไฟล์ รูปแบบ YYYY-MM-DDTHH:MM (เวลาไทย)')
    parser.add_argument('--include-entries',action='store_true',help='นำเข้ารายการเดิมจากชีตสถานีด้วย')
    parser.add_argument('--share',action='store_true',help='เปิดดูข้อมูลจากอุปกรณ์ในเครือข่ายเดียวกัน')
    parser.add_argument('--view-password',help='รหัสสำหรับอุปกรณ์ที่เปิดดูข้อมูล')
    parser.add_argument('--port',type=int,default=0)
    args = parser.parse_args()
    if args.office_sent_at and (not args.import_excel or args.include_entries):
        parser.error('--office-sent-at ใช้กับ --import-excel สำหรับไฟล์เต็มสะสม')
    app = create_app()
    if args.import_excel:
        try:
            if args.office_sent_at:
                office = app.config['OFFICE']
                draft = office.preview(args.import_excel,args.import_excel.name,args.office_sent_at)
                print(office.commit(draft['token']) if 'token' in draft else draft)
            else:
                app.config['OPS'].backup('before-cli-import')
                print(app.config['STORE'].import_excel(args.import_excel,args.include_entries))
        except (ValueError,OSError) as error:
            parser.error(str(error))
    if args.share:
        import secrets
        password=args.view_password or secrets.token_urlsafe(9)
        app.config['SHARING'].configure(True,password)
        print('รหัสสำหรับเปิดดูจากอุปกรณ์อื่น: '+password,flush=True)
    server = make_server('0.0.0.0',args.port,app,threaded=True)
    from app.internet import Internet
    viewer=create_app(app.config['STORE'].path,viewer_only=True,request_lock=app.config['REQUEST_LOCK'])
    viewer_server=make_server('127.0.0.1',0,viewer,threaded=True)
    internet=Internet(f'http://127.0.0.1:{viewer_server.server_port}',Path(app.config['STORE'].path).parent)
    app.config['INTERNET']=internet
    threading.Thread(target=viewer_server.serve_forever,daemon=True).start()
    url = f'http://127.0.0.1:{server.server_port}'
    print(f'โปรแกรมงานอ้อย: {url}',flush=True)
    if args.browser:
        webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            internet.stop();viewer_server.shutdown();server.server_close();viewer_server.server_close()
    else:
        import webview
        webview.settings['ALLOW_DOWNLOADS'] = True
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            webview.create_window('โปรแกรมงานอ้อย 2570',url,width=1440,height=920,min_size=(1000,700))
            webview.start()
        finally:
            internet.stop();viewer_server.shutdown();server.shutdown();server.server_close();viewer_server.server_close()

if __name__ == '__main__':
    main()
