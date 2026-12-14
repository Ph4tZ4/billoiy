# BillOiy — Deployment Handoff & Status

เอกสารสรุปสถานะงานล่าสุดสำหรับส่งต่อให้ AI หรือทีมพัฒนาทำงานต่อได้ทันที
*(อัปเดตล่าสุด: 2026-12-11 • ไม่มีการเก็บรหัสผ่าน/token จริงในไฟล์นี้)*

---

## 1. สถานะปัจจุบัน (สรุป)

- เว็บใช้งานจริงแล้วที่ **`https://billoiy.bobok.site`** (`/api/health` → `{"app":"BillOiy","configured":true,"mode":"web","ok":true}`)
- รันบน **Oracle Cloud Free VPS** (เครื่องเดียวกับโปรเจกต์ allkons) ด้วย Docker Compose + **Cloudflare Tunnel**
- Auto deploy: `git push` ขึ้น `main` → GitHub Actions รันเทสต์ → SSH เข้า VPS สั่ง build ใหม่ → เช็ก health (เขียวครบ)
- ข้อมูลตั้งต้นนำเข้าจาก `Data/DatabaseAndDataLast.xlsx` แล้ว: บิล 1,461 / สถานี 29 / รายการที่ยิงแล้ว 887

### ประวัติการตัดสินใจเรื่องโฮสต์
| ตัวเลือก | ผล | เหตุผล |
|---|---|---|
| Z.com Lite L-4 (DirectAdmin) | ยกเลิก | Setup Python App ขึ้น "Apache Passenger is required by Python Selector" — เซิร์ฟเวอร์ไม่รองรับ Python |
| Railway | ยกเลิก | ต้องอัปเกรดแผนเสียเงิน |
| Render | ไม่ใช้ | แผนฟรีไม่มี persistent disk → SQLite หายทุก deploy |
| **Oracle Cloud Free VPS** | **ใช้งานจริง** | ฟรี, Singapore, ARM64, มี Docker อยู่แล้ว, RAM/ดิสก์เหลือเฟือ |

---

## 2. ข้อมูลโปรเจกต์และโครงสร้างระบบ

- **Repository:** `https://github.com/Ph4tZ4/billoiy.git` (public, branch `main`)
- **Stack บนเว็บ:** Python 3.12 + Flask 3.1 + openpyxl + **SQLite** (`cane.sqlite3`) รันด้วย gunicorn
  - `src/` (Rust/Axum) และ `run.py` (pywebview) ใช้ฝั่ง Desktop เท่านั้น — ไม่ได้ขึ้นเว็บ
  - โค้ดฝั่ง Python (`app/`) กับ Rust (`src/`) ทำงานเหมือนกัน แก้ logic ฝั่งหนึ่งต้องแก้อีกฝั่งให้ตรง
  - ห้ามใช้ `requirements.txt` บนเซิร์ฟเวอร์ (มี `pywebview`) — ใช้ `requirements-web.txt`
- **การไหลของ request:** ผู้ใช้ → Cloudflare (DNS ของ `bobok.site` อยู่ที่ Cloudflare) → Tunnel `billoiy` → container `cloudflared` → `http://billoiy:8080` (gunicorn) → SQLite ใน `/data`
- **ไม่มี port เปิดออกอินเทอร์เน็ต** นอกจาก SSH (22) — เว็บวิ่งผ่าน tunnel อย่างเดียว

### VPS
- SSH: `ssh allkons-vps` (กำหนดใน `~/.ssh/config` บนเครื่อง Mac ของเจ้าของ, user `ubuntu`)
- Ubuntu 24.04 aarch64 (VM.Standard.A1.Flex), 2 CPU, RAM ~11 GB, ดิสก์ 96 GB, region `ap-singapore-1`
- โฟลเดอร์:
  - `~/billoiy/` — git clone ของ repo + ไฟล์ `.env` (chmod 600, ไม่อยู่ใน git)
  - `~/billoiy_data/` — `cane.sqlite3` + `backups/` (mount เป็น `/data` ใน container, deploy ไม่ทับ)
- Containers (compose project `billoiy`):
  - `billoiy-billoiy-1` — แอป (จำกัด 1 CPU / RAM 1 GB)
  - `billoiy-cloudflared-1` — tunnel (`cloudflare/cloudflared:2026.12.0`, เปิดด้วย profile `tunnel`)

### ไฟล์ `.env` บน VPS (ค่าจริงอยู่บนเครื่องเท่านั้น)
```
BILLOIY_ADMIN_PASSWORD=<อย่างน้อย 8 ตัวอักษร>
TUNNEL_TOKEN=<token ของ Cloudflare Tunnel "billoiy">
COMPOSE_PROFILES=tunnel
BILLOIY_SHEET_ID=<ID ของ Google Sheet บิลรับอ้อย70>
GOOGLE_API_KEY=<API key ที่จำกัดให้ใช้ได้แค่ Google Sheets API>
```
ห้าม commit Sheet ID: repo เป็น public และชีตเปิดให้ทุกคนที่มีลิงก์อ่านได้
แก้แล้วต้องรัน `cd ~/billoiy && docker compose up -d` (container จะถูกสร้างใหม่อัตโนมัติ)

### Cloudflare
- Zero Trust → Networks → Tunnels → **`billoiy`** (Tunnel ID `e8793549-...`)
- Route: Published application `billoiy.bobok.site` → `http://billoiy:8080` (CNAME สร้างอัตโนมัติไปที่ `<tunnel-id>.cfargotunnel.com`)
- Replica ที่ถูกต้องมี **1 ตัว** (VPS) — ถ้าเห็น replica จาก MacBook ให้ disconnect (มันหา `billoiy:8080` ไม่เจอ ทำให้เกิด 502 เป็นระยะ)

---

## 3. ไฟล์ที่เกี่ยวกับ deploy

| ไฟล์ | หน้าที่ |
|---|---|
| `Dockerfile` | `python:3.12-slim` + `requirements-web.txt` + gunicorn (**1 worker**, 8 threads, timeout 300s); ตั้ง `WEB_HOST_MODE=1`, `CANE_DATA_DIR=/data` |
| `.dockerignore` | ส่งเข้า image เฉพาะ `Dockerfile`, `requirements-web.txt`, `passenger_wsgi.py`, `app/` (ไม่รวม `app/src`) |
| `compose.yaml` | service `billoiy` + `cloudflared` (profile `tunnel`), volume `../billoiy_data:/data` |
| `passenger_wsgi.py` | WSGI entry (`application`) ใช้ทั้ง gunicorn และ Passenger |
| `.github/workflows/deploy.yml` | job `test` (unittest) → job `deploy` (SSH เข้า VPS) → เช็ก `https://billoiy.bobok.site/api/health` |

**ทำไมต้อง 1 worker:** SQLite + `request_lock` (threading.RLock) ใช้ร่วมกันได้ภายใน process เดียวเท่านั้น ห้ามเพิ่ม `--workers` หรือ replica

### Auto deploy (GitHub Actions)
- Secrets: `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`, `VPS_HOST`
- Key นี้ถูกล็อกใน `~/.ssh/authorized_keys` บน VPS ด้วย `restrict,command="cd /home/ubuntu/billoiy && git pull --ff-only -q && docker compose up -d --build --remove-orphans ..."` — รันได้แค่คำสั่ง deploy ไม่มี shell
- สำเนา authorized_keys ก่อนแก้: `~/.ssh/authorized_keys.bak-billoiy`
- Secrets ที่ค้างและไม่ใช้แล้ว: `FTP_SERVER`, `FTP_USERNAME`, `FTP_PASSWORD`, `BILLOIY` (ลบได้)

---

## 4. ข้อห้ามสำคัญ (VPS ใช้ร่วมกับโปรเจกต์อื่น)

บนเครื่องเดียวกันมี compose project `allkons-cm`, `allkons-demo`, `bimforge-devdb` และ tunnel `allkons-tunnel`
- **ห้าม** `docker system prune` / `docker volume prune` / restart Docker daemon / reboot โดยไม่นัดเวลา
- **ห้าม** แตะโฟลเดอร์ `~/allkons*`, `~/bimforge-devdb` หรือแก้ firewall/iptables
- สั่ง `docker compose ...` จากใน `~/billoiy` เท่านั้น
- **ห้าม** commit `Data/`, `DataBaseAndDataMock/`, `*.xlsx`, `*.sqlite3`, `.env` (กันไว้ใน `.gitignore` แล้ว)

---

## 5. งานประจำ / วิธีทำ

### เช็กสถานะ
```
curl -s https://billoiy.bobok.site/api/health
ssh allkons-vps 'docker compose -f ~/billoiy/compose.yaml ps'
ssh allkons-vps 'docker logs --tail 50 billoiy-billoiy-1'
```

### นำเข้า Excel ทั้งชุด (บิล + ชีตสถานี)
ปุ่มนำเข้าบนเว็บ (`/api/import/preview`) รับเฉพาะไฟล์บิลรายวันจากสำนักงาน ถ้าต้องโหลดไฟล์ทั้งชุด (ชีต `DataBase` + ชีตสถานี) ใช้ `Store.import_excel(path, include_entries=True)`:
```
scp Data/<file>.xlsx allkons-vps:billoiy_data/import.xlsx
ssh allkons-vps 'docker exec billoiy-billoiy-1 python -c "
from pathlib import Path
from app.core import Store
from app.operations import Operations
s=Store(Path(\"/data/cane.sqlite3\")); Operations(s).backup(\"before-xlsx-import\")
print(s.import_excel(\"/data/import.xlsx\", True))
"; rm -f ~/billoiy_data/import.xlsx'
```
- ฟังก์ชันนี้ **ลบ bills/stations เดิมแล้วโหลดใหม่** (entries เดิมคงไว้ ข้ามบิลซ้ำ) และจะปฏิเสธถ้าเคยนำเข้าผ่านหน้าตรวจไฟล์รายวันแล้ว (`office_imports` ไม่ว่าง)
- ไฟล์ 58 MB ใช้เวลา ~1 นาที, RAM ~110 MB — ทดสอบบน DB ชั่วคราวก่อนได้

### สำรอง / ดึงฐานข้อมูลลงเครื่อง
```
ssh allkons-vps 'ls -lh ~/billoiy_data/backups | tail'
scp allkons-vps:billoiy_data/cane.sqlite3 ./cane-from-vps.sqlite3
```
หรือใช้ `/api/backup/download` จากหน้าเว็บ (ต้องล็อกอินผู้ดูแล)

### หมุน Tunnel token
Cloudflare → Tunnels → `billoiy` → **Rotate token** → แก้ `TUNNEL_TOKEN` ใน `~/billoiy/.env` → `docker compose up -d`

### ซิงก์ Google Sheet (`app/sheet_sync.py`)
- ถ้ามี `BILLOIY_SHEET_ID` + `GOOGLE_API_KEY` แอปจะดึงชีตทุก 60 วินาทีผ่าน Sheets API (ชีตต้องแชร์แบบ "ทุกคนที่มีลิงก์ดูได้")
- ชีต `DataBase` จะแทนตารางบิล (ใช้ขั้นตอนเดียวกับการนำเข้า Excel รายวัน ไม่สร้าง backup ทุกรอบ แต่มี backup `daily` วันละครั้ง)
- ชีตสถานี (แถว 2 คอลัมน์ T = `ช่องยิงบาร์โค้ด`) เป็น **ต้นทางของรายการยิง**: เพิ่ม/แก้เบรค/แก้ราคา (เก็บเป็น `manual_price`)/ลบ ตามชีต ยกเว้นรายการที่จ่ายแล้ว ส่วนบิลที่ยิงในโปรแกรมแต่ไม่มีในชีตจะถูกลบ
- กันพลาด: ถ้าบิลหายจาก DataBase เกิน 20 หรือรายการหายจากชีตเกิน 20 ในรอบเดียว จะไม่อัปเดตส่วนนั้น และขึ้น `sheet sync:` ใน `docker logs billoiy-billoiy-1`
- ถ้าตั้งใจลบจำนวนมาก: สำรองก่อน แล้วรัน `sync_once(..., max_missing=10**9, max_delete=10**9)` หนึ่งครั้งผ่าน `docker exec`
- ประวัติทุกการเปลี่ยนแปลงอยู่ในตาราง `history` (action `sheet_add`/`sheet_update`/`sheet_delete`/`sheet_sync`)

---

## 6. งานที่ยังค้าง

- [ ] **Rotate Tunnel token** — token ปัจจุบันเคยถูกวางในแชตและอยู่ใน shell history ของ Mac
- [ ] ปิด `cloudflared tunnel run --token ...` ที่เคยรันบน Mac (ถ้ายังเปิด) และตรวจว่า Replicas = 1
- [ ] ลบ GitHub secrets ที่ไม่ใช้: `FTP_*`, `BILLOIY`
- [ ] ผู้ใช้ทดสอบบนเว็บจริง: ล็อกอิน, Dashboard, ยิงบิล, นำเข้า Excel รายวัน, รายงานรายสถานี (เทียบยอดกับ Excel 1–2 สถานี), ออกจากระบบ
- [ ] จำกัดจำนวนไฟล์ใน `backups/` (สร้างทุกวัน + ก่อนทุกการแก้ไข; บน Mac เคยโตถึง ~215 MB) — ดิสก์ VPS ว่าง ~80 GB จึงยังไม่เร่งด่วน
- [ ] VPS แจ้ง "System restart required" — นัดเวลา reboot ที่ไม่กระทบทั้ง BillOiy และ allkons
- [ ] ฐานข้อมูลเก่าบน Mac (`~/.cane2570/cane.sqlite3`, บิล 1,026) **ไม่ได้** ย้ายขึ้น เพราะใช้ Excel ชุดใหม่กว่าแทน — ถ้ามีรายการยิงบน Mac ที่ไม่มีใน Excel ต้องตรวจเพิ่ม

---

## 7. Troubleshooting

- **`/api/health` ได้ `configured: false` / หน้าเว็บ 503:** `BILLOIY_ADMIN_PASSWORD` ใน `.env` ว่างหรือสั้นกว่า 8 ตัว → แก้แล้ว `docker compose up -d`
- **502 / 530 จาก Cloudflare:** container `cloudflared` หรือ `billoiy` ไม่รัน, หรือมี replica แปลกปลอม (เช่นจาก Mac) ต่อ tunnel อยู่ → ดูหน้า Tunnel และ `docker compose ps`
- **404 หน้า Apache:** DNS กลับไปชี้ Z.com (`118.27.146.22`) → ตรวจว่า `billoiy` ใน Cloudflare DNS เป็น CNAME ไป `*.cfargotunnel.com`
- **GitHub Actions ล้มที่ขั้น SSH:** ตรวจ secrets `VPS_*`, ตรวจว่าบรรทัด forced-command ยังอยู่ใน `~/.ssh/authorized_keys`, และ fail2ban ไม่ได้แบน IP runner
- **ล็อกอินไม่ได้ / 403:** ต้องเข้าผ่าน `https://` (cookie `Secure`), เปลี่ยนรหัสผ่านแล้ว session เก่าจะหมดอายุทันที (ตั้งใจ)
- **นำเข้าไฟล์ใหญ่ timeout:** gunicorn timeout 300s และ container จำกัด RAM 1 GB — ปรับใน `Dockerfile` / `compose.yaml`
