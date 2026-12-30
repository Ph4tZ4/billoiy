let operationTab = 'failed', operationData, detailId, bulkDraft;
const dateToday = () => `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-${String(new Date().getDate()).padStart(2, '0')}`;

function report(filters) {
  const a = document.createElement('a');
  a.href = '/api/report?' + new URLSearchParams(filters);
  a.download = 'cane-report.xlsx';
  a.click();
}
$('report-dashboard').onclick = () => report(dashboardFilters);

async function reloadViews() { await refresh(); await loadDashboard(); }

function setOpsStatus(text = '', isError = false) {
  const el = $('operations-message');
  el.textContent = text;
  el.hidden = !text;
  el.classList.toggle('error', isError);
}

$('operations-open').onclick = async () => {
  setView('operations');
  renderOperations();
  await loadOperations();
};

async function loadOperations() {
  try {
    const [data, sharing, purchase, customers] = await Promise.all([
      api('/api/operations'), api('/api/sharing'), api('/api/purchase-rates'), api('/api/customers')
    ]);
    operationData = { ...data, sharing, purchase, customers };
    syncFailedBadge(data.failed.length);
    renderOperations();
  } catch (error) {
    setOpsStatus(error.message, true);
    toast(error.message, 'error');
  }
}

const opTabBar = document.querySelector('.operation-tabs');
opTabBar.onclick = e => {
  const b = e.target.closest('[data-tab]');
  if (b) { operationTab = b.dataset.tab; renderOperations(); }
};
opTabBar.addEventListener('keydown', e => {
  const tabs = [...opTabBar.querySelectorAll('[role="tab"]')];
  const idx = tabs.indexOf(document.activeElement);
  if (idx < 0) return;
  let next = -1;
  if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % tabs.length;
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = tabs.length - 1;
  if (next >= 0) {
    e.preventDefault();
    tabs[next].focus();
    operationTab = tabs[next].dataset.tab;
    renderOperations();
  }
});

function renderOperations() {
  const d = operationData, root = $('operations-content');
  setOpsStatus('');
  document.querySelectorAll('.operation-tabs [data-tab]').forEach(b => {
    const active = b.dataset.tab === operationTab;
    b.setAttribute('aria-selected', String(active));
    b.tabIndex = active ? 0 : -1;
  });

  if (!d) {
    root.innerHTML = '<div class="ops-card"><div class="ops-card-body"><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-card"></div></div></div>';
    return;
  }

  if (operationTab === 'failed') {
    root.innerHTML = `<section class="ops-card">
      <div class="ops-card-head">
        <div><h2>บิลยิงไม่สำเร็จ</h2><p>บิลที่หาไม่พบในฐานกลางหรือยิงไม่สำเร็จ เมื่ออัปเดตไฟล์สำนักงานแล้วกดตรวจใหม่ได้ทันที</p></div>
        <span class="badge ${d.failed.length ? 'danger' : ''}">${fmt(d.failed.length, 0)} รายการ</span>
      </div>
      <div class="ops-list">${d.failed.map(r =>
        `<div class="ops-row"><div class="ops-row-main">
          <div class="ops-row-title"><span>${esc(r.bill)}</span><span class="badge warn">${esc(r.reason)}</span></div>
          <div class="ops-row-meta">บันทึกเมื่อ ${esc(r.created)}${r.brake ? ' • เบรค ' + fmt(r.brake) + ' บ.' : ''}</div>
        </div><div class="ops-row-actions"><button type="button" class="button primary" data-retry="${r.id}">ตรวจใหม่</button></div></div>`
      ).join('') || `<div class="ops-empty"><div class="ops-empty-icon"><svg class="ico"><use href="#i-check"/></svg></div><h3>ไม่มีบิลค้างตรวจ</h3><p>รายการยิงบิลทั้งหมดเรียบร้อยดี</p></div>`}</div>
    </section>`;
  }

  if (operationTab === 'customers') renderCustomers(root, d.customers);
  if (operationTab === 'purchase') renderPurchaseRates(root, d.purchase);

  if (operationTab === 'rates') {
    root.innerHTML = `<section class="ops-card">
      <div class="ops-card-head">
        <div><h2>ตั้งอัตราราคาโรงงาน</h2><p>คำนวณกำไร / ขาดทุนตามวันที่ออกบิลของแต่ละรายการ</p></div>
      </div>
      <form id="rate-form">
        <div class="ops-card-body">
          <div class="form-grid cols-4">
            <label>ฤดูผลิต<input name="season" required placeholder="เช่น 2570"></label>
            <label>วันที่มีผล<input id="rate-start" type="text" autocomplete="off"></label>
            <label>ราคาฐาน (บาท)<input name="base" type="number" step="0.01" min="0" value="1100" required></label>
            <label>อัตราต่อ CCS<input name="factor" type="number" step="0.01" min="0" value="66" required></label>
          </div>
        </div>
        <div class="ops-card-foot">
          <span class="foot-note">สูตร: (CCS − 10) × อัตราต่อ CCS + ราคาฐาน</span>
          <div class="foot-actions"><button type="submit" class="button primary">บันทึกอัตรา</button></div>
        </div>
      </form>
    </section>
    <section class="ops-card">
      <div class="ops-card-head">
        <div><h3>ประวัติอัตราราคาโรงงาน</h3><p>เรียงจากวันที่มีผลล่าสุด</p></div>
        <span class="badge neutral">${fmt(d.rates.length, 0)} รายการ</span>
      </div>
      <div class="ops-table-wrap">
        <table>
          <thead><tr><th>ฤดูผลิต</th><th>วันที่มีผล</th><th class="num">ราคาฐาน (บาท)</th><th class="num">อัตราต่อ CCS</th></tr></thead>
          <tbody>${d.rates.map(r =>
            `<tr><td><strong>${esc(r.season)}</strong></td><td>${esc(r.start === '0001-01-01' ? 'ค่าเริ่มต้น' : isoToDisplay(r.start) || r.start)}</td><td class="num">${fmt(r.base)}</td><td class="num">${fmt(r.factor)}</td></tr>`
          ).join('') || '<tr><td colspan="4" class="chart-empty">ยังไม่มีอัตราโรงงานที่บันทึกไว้</td></tr>'}</tbody>
        </table>
      </div>
    </section>`;
    enhanceDate('rate-start');
    $('rate-form').onsubmit = async e => {
      e.preventDefault();
      const form = new FormData(e.target), start = calendarControls['rate-start'].getIso();
      if (!start) { setOpsStatus('กรุณาเลือกวันที่มีผล', true); return; }
      await operationAction(async () => {
        await api('/api/rates', { season: form.get('season'), start, base: form.get('base'), factor: form.get('factor') });
        await reloadViews();
      }, 'บันทึกราคาโรงงานแล้ว');
    };
  }

  if (operationTab === 'backups') {
    root.innerHTML = `<section class="ops-card">
      <div class="ops-card-head">
        <div><h2>สำรองฐานข้อมูลบนเครื่อง</h2><p>ระบบสำรองอัตโนมัติวันละ 1 ครั้งเมื่อเปิดโปรแกรม และก่อนนำเข้า ตรวจข้อมูล แก้ราคา หรือกู้คืน</p></div>
        <button type="button" class="button primary" data-action="backup">
          <svg class="ico" aria-hidden="true"><use href="#i-db"/></svg> สำรองตอนนี้
        </button>
      </div>
    </section>
    <section class="ops-card">
      <div class="ops-card-head">
        <div><h3>ไฟล์สำรองทั้งหมด</h3><p>เก็บอยู่ในโฟลเดอร์ backups ข้างฐานข้อมูล</p></div>
        <span class="badge neutral">${fmt(d.backups.length, 0)} ไฟล์</span>
      </div>
      <div class="ops-list">${d.backups.map(b =>
        `<div class="ops-row"><div class="ops-row-main">
          <div class="ops-row-title"><span>${esc(b.name)}</span><span class="badge neutral">${fmt(b.size / 1048576)} MB</span></div>
        </div><div class="ops-row-actions">
          <a class="button secondary" href="/api/backup/download?${new URLSearchParams({ name: b.name })}">ดาวน์โหลด</a>
          <button type="button" class="button secondary" data-restore="${esc(b.name)}">กู้คืน</button>
        </div></div>`
      ).join('') || '<div class="ops-empty"><h3>ยังไม่มีไฟล์สำรอง</h3><p>กดปุ่ม "สำรองตอนนี้" ด้านบนเพื่อสร้างจุดสำรองแรก</p></div>'}</div>
    </section>`;
  }

  if (operationTab === 'history') {
    const actionMeta = {
      update: ['แก้ไขรายการ', 'neutral'], bulk_update: ['แก้ราคาหลายบิล', 'warn'], delete: ['ลบบิล', 'danger'],
      restore_entry: ['คืนรายการ', ''], payment: ['เปลี่ยนการจ่าย', 'info'], factory_rate: ['ราคาโรงงาน', 'neutral'],
      import: ['นำเข้า Excel', ''], recheck: ['ตรวจข้อมูล', 'neutral'], office_update: ['ไฟล์สำนักงานอัปเดต', 'info'],
      purchase_rate: ['ตั้งราคาจ่าย', ''], purchase_rate_delete: ['ลบราคาจ่าย', 'danger'], reprice: ['คำนวณราคาใหม่', 'neutral'],
      paper_time: ['เวลาออกบิล', 'info'], manual_price: ['ราคาเฉพาะบิล', 'warn'],
      customer: ['เจ้าของรถ', 'neutral'], customer_delete: ['ลบเจ้าของรถ', 'danger'],
      bill_state: ['แก้การมาเบิก', 'info'],
      vehicle: ['ผูกทะเบียน', 'neutral'], vehicle_delete: ['ถอดทะเบียน', 'danger']
    };
    root.innerHTML = `<section class="ops-card">
      <div class="ops-card-head">
        <div><h2>ประวัติการทำงาน</h2><p>แสดง 500 รายการล่าสุด สามารถกดคืนรายการสำหรับบิลที่ลบไปแล้วได้</p></div>
        <div class="search-field" style="min-width:220px;max-width:300px">
          <svg class="ico search-ico" aria-hidden="true"><use href="#i-search"/></svg>
          <input id="history-filter" type="search" placeholder="กรองเลขบิลหรือกิจกรรม…" aria-label="กรองประวัติ">
        </div>
      </div>
      <div id="history-list" class="ops-list"></div>
    </section>`;
    const drawHistory = () => {
      const q = ($('history-filter').value || '').trim().toLowerCase();
      const items = d.history.filter(h => {
        if (!q) return true;
        const [label] = actionMeta[h.action] || [h.action, 'neutral'];
        return [label, h.created, h.before_data, h.after_data].join(' ').toLowerCase().includes(q);
      });
      $('history-list').innerHTML = items.map(h => {
        const before = JSON.parse(h.before_data || 'null'), after = JSON.parse(h.after_data || 'null');
        const [label, tone] = actionMeta[h.action] || [h.action, 'neutral'];
        const title = (before || after)?.bill || (before || after)?.name || (before || after)?.plate || 'ระบบจัดการข้อมูล';
        const priceDiff = before && after && h.action.includes('update') && before.price !== after.price
          ? ` • ราคา ${fmt(before.price)} → ${fmt(after.price)} บ.` : '';
        const stateDiff = h.action === 'bill_state' ? ' • ' + billStateChange(before, after) : '';
        return `<div class="ops-row"><div class="ops-row-main">
          <div class="ops-row-title"><span class="badge ${tone}">${esc(label)}</span><span>${esc(title)}</span></div>
          <div class="ops-row-meta">${esc(localStamp(h.created))}${esc(priceDiff + stateDiff)}</div>
        </div><div class="ops-row-actions">${h.action === 'delete' ? `<button type="button" class="button secondary" data-undo="${h.id}">คืนรายการ</button>` : ''}</div></div>`;
      }).join('') || '<div class="ops-empty"><h3>ไม่พบรายการประวัติ</h3><p>ยังไม่มีกิจกรรมที่ตรงกับคำค้นหา</p></div>';
    };
    drawHistory();
    $('history-filter').oninput = drawHistory;
  }

  if (operationTab === 'sharing') {
    const share = d.sharing, net = share.internet || { state: 'unavailable' };
    const running = net.state === 'running', starting = net.state === 'starting';
    const netBadge = running ? '<span class="status">เชื่อมต่อแล้ว</span>'
      : starting ? '<span class="status info">กำลังเชื่อมต่อ…</span>'
      : '<span class="badge neutral">ปิดอยู่</span>';

    root.innerHTML = `<section class="ops-card">
      <div class="ops-card-head">
        <div><h2>ตั้งค่าการเปิดดูจากอุปกรณ์อื่น</h2><p>มือถือ แท็บเล็ต และ iPad สามารถเปิดดู กรอง และดาวน์โหลดรายงานได้ (แก้ไขหรือลบไม่ได้)</p></div>
        <span class="badge ${share.enabled ? '' : 'neutral'}">${share.enabled ? 'เปิดใช้งานอยู่' : 'ปิดไว้'}</span>
      </div>
      <form id="sharing-form">
        <div class="ops-card-body">
          <label class="ops-toggle-row">
            <div><strong>อนุญาตให้อุปกรณ์อื่นเข้าดูข้อมูล</strong><small>เปลี่ยนรหัสหรือปิดการใช้งานจะบังคับให้อุปกรณ์อื่นล็อกอินใหม่ทันที</small></div>
            <input id="sharing-enabled" type="checkbox" ${share.enabled ? 'checked' : ''}>
          </label>
          <div class="form-grid">
            <label>รหัสเข้าใช้งาน (อย่างน้อย 8 ตัวอักษร)
              <input id="sharing-password" type="password" autocomplete="new-password" minlength="8" placeholder="${share.configured ? 'เว้นว่างเพื่อใช้รหัสเดิม' : 'ตั้งรหัสอย่างน้อย 8 ตัวอักษร'}">
            </label>
          </div>
        </div>
        <div class="ops-card-foot">
          <span class="foot-note">${share.configured ? 'ตั้งรหัสผ่านไว้แล้ว' : 'ยังไม่ได้ตั้งรหัสผ่าน'}</span>
          <div class="foot-actions"><button type="submit" class="button primary">บันทึกการตั้งค่า</button></div>
        </div>
      </form>
    </section>

    <div class="sharing-grid">
      <section class="ops-card">
        <div class="ops-card-head">
          <div><h3>ผ่านอินเทอร์เน็ต (ทุกที่)</h3><p>ลิงก์ HTTPS ชั่วคราวผ่าน Cloudflare</p></div>
          ${netBadge}
        </div>
        <div class="ops-card-body">
          <div class="connection-actions">
            <button type="button" class="button primary" id="internet-start" ${!share.enabled || starting || running || net.state === 'unavailable' ? 'disabled' : ''}>${starting ? 'กำลังเชื่อมต่อ…' : running ? 'เชื่อมต่อแล้ว' : 'เริ่มการเชื่อมต่อ'}</button>
            <button type="button" class="button secondary" id="internet-stop" ${!running && !starting ? 'hidden' : ''}>หยุดการเชื่อมต่อ</button>
          </div>
          <div id="internet-status" role="status">
            ${net.error ? `<p class="connection-error">${esc(net.error)}</p>` : ''}
            ${running && net.url ? `<div class="url-box"><code>${esc(net.url)}</code><button type="button" class="button secondary" data-copy="${esc(net.url)}">คัดลอก</button></div>` : ''}
            ${starting ? '<p class="hint">กำลังสร้างลิงก์ HTTPS อาจใช้เวลาสักครู่…</p>' : ''}
          </div>
          <p class="hint">เครื่องหลักต้องเปิดโปรแกรมและต่ออินเทอร์เน็ตไว้ ลิงก์จะเปลี่ยนใหม่ทุกครั้งที่เริ่ม</p>
        </div>
      </section>

      <section class="ops-card">
        <div class="ops-card-head">
          <div><h3>ในเครือข่าย Wi‑Fi เดียวกัน</h3><p>เปิดตรงในวง LAN ไม่ต้องออกอินเทอร์เน็ต</p></div>
        </div>
        <div class="ops-card-body">
          ${share.enabled
            ? (share.urls.map(url => `<div class="url-box"><code>${esc(url)}</code><button type="button" class="button secondary" data-copy="${esc(url)}">คัดลอก</button></div>`).join('') || '<p class="hint">ไม่พบที่อยู่เครือข่าย กรุณาเชื่อมต่อ Wi‑Fi</p>')
            : '<p class="hint">เปิดอนุญาตด้านบนและกดบันทึกก่อนเพื่อแสดงลิงก์ Wi‑Fi</p>'}
        </div>
      </section>
    </div>`;

    $('sharing-form').onsubmit = async e => {
      e.preventDefault();
      await operationAction(() => api('/api/sharing', { enabled: $('sharing-enabled').checked, password: $('sharing-password').value || undefined }), 'บันทึกการตั้งค่าการแชร์แล้ว');
    };
    $('internet-start').onclick = async () => {
      try { d.sharing.internet = await api('/api/internet/start', {}); renderOperations(); pollInternet(); }
      catch (e) { setOpsStatus(e.message, true); toast(e.message, 'error'); }
    };
    $('internet-stop').onclick = async () => { await operationAction(() => api('/api/internet/stop', {}), 'หยุดการเชื่อมต่ออินเทอร์เน็ตแล้ว'); };
    if (starting || running) pollInternet();
  }
}

async function operationAction(fn, okText = 'ดำเนินการเรียบร้อย') {
  try {
    await fn();
    await loadOperations();
    setOpsStatus(okText);
    toast(okText, 'success');
  } catch (e) {
    setOpsStatus(e.message, true);
    toast(e.message, 'error');
  }
}

$('operations-content').onclick = async e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.copy) {
    try { await navigator.clipboard.writeText(b.dataset.copy); toast('คัดลอกลิงก์แล้ว', 'success'); setOpsStatus('คัดลอกลิงก์แล้ว'); }
    catch { setOpsStatus(b.dataset.copy); }
    return;
  }
  if (b.dataset.action === 'backup') await operationAction(() => api('/api/backup', {}), 'สำรองฐานข้อมูลเรียบร้อยแล้ว');
  if (b.dataset.restore) {
    const ok = await confirmDialog({
      title: 'กู้คืนฐานข้อมูล',
      body: `ยืนยันกู้คืนข้อมูลทั้งหมดจากไฟล์ ${b.dataset.restore}?\nระบบจะสำรองข้อมูลปัจจุบันไว้ให้ก่อนโดยอัตโนมัติ`,
      confirmText: 'กู้คืนข้อมูล',
      danger: true,
    });
    if (ok) await operationAction(async () => { await api('/api/restore', { name: b.dataset.restore }); await reloadViews(); }, 'กู้คืนฐานข้อมูลเรียบร้อยแล้ว');
  }
  if (b.dataset.retry) await operationAction(async () => { await api('/api/failed/retry', { id: Number(b.dataset.retry) }); await reloadViews(); }, 'ตรวจบิลใหม่เรียบร้อยแล้ว');
  if (b.dataset.undo) await operationAction(async () => { await api('/api/undo-delete', { id: Number(b.dataset.undo) }); await reloadViews(); }, 'คืนรายการบิลเรียบร้อยแล้ว');
};

const targetTypeLabels = { '': 'ราคากลาง', customer: 'เจ้าของรถ', family: 'ครอบครัว', location: 'พื้นที่' };

function renderCustomers(root, { customers, families, locations, unassigned_plates }) {
  root.innerHTML = `<div class="ops-toolbar">
      <div class="ops-toolbar-left">
        <div class="search-field">
          <svg class="ico search-ico" aria-hidden="true"><use href="#i-search"/></svg>
          <input id="cust-filter" type="search" placeholder="ค้นหาชื่อเจ้าของ, ครอบครัว, เจ๊/เสี่ย, พื้นที่, ทะเบียน…" aria-label="ค้นหาเจ้าของรถ">
        </div>
        <span id="cust-count" class="badge neutral">${fmt(customers.length, 0)} รายชื่อ</span>
      </div>
      <div class="ops-toolbar-actions">
        <button type="button" class="button secondary" id="toggle-veh-form">+ ผูกทะเบียน${unassigned_plates.length ? ` (${fmt(unassigned_plates.length, 0)})` : ''}</button>
        <button type="button" class="button primary" id="toggle-cust-form">+ เพิ่มเจ้าของรถ</button>
      </div>
    </div>

    <section id="cust-form-card" class="ops-card" ${customers.length ? 'hidden' : ''}>
      <div class="ops-card-head">
        <div><h3 id="cust-drawer-title">เพิ่มรายชื่อเจ้าของรถ</h3><p>บันทึกชื่อ กลุ่มครอบครัว ชื่อเรียก และพื้นที่ เพื่อใช้คำนวณราคาจ่าย</p></div>
        <button type="button" class="icon-button" id="close-cust-form" aria-label="ปิดฟอร์ม"><svg class="ico"><use href="#i-close"/></svg></button>
      </div>
      <form id="customer-form">
        <input id="cust-id" type="hidden">
        <div class="ops-card-body">
          <div class="form-grid cols-3">
            <label>ชื่อเจ้าของรถ *<input id="cust-name" required maxlength="120" placeholder="เช่น เสี่ยสมชาย หรือ นายเอ"></label>
            <label>ครอบครัว / กลุ่ม<input id="cust-family" autocomplete="off" data-list="cust-families" maxlength="200" placeholder="เช่น บ้านเสี่ยสมชาย"></label>
            <label>ชื่อเรียก / เจ๊-เสี่ย / ลูกน้อง<input id="cust-aliases" maxlength="200" placeholder="คั่นด้วย , เช่น เจ๊แดง, เสี่ยชาย"></label>
            <label>พื้นที่ / จังหวัด-อำเภอ<input id="cust-location" autocomplete="off" data-list="cust-locations" maxlength="200" placeholder="เช่น อ.ด่านซ้าย จ.เลย"></label>
            <label>เบอร์โทร<input id="cust-phone" maxlength="200" placeholder="ไม่บังคับ"></label>
            <label>หมายเหตุ<input id="cust-note" maxlength="200" placeholder="ไม่บังคับ"></label>
          </div>
        </div>
        <div class="ops-card-foot">
          <span class="foot-note">1 รายชื่อผูกทะเบียนรถได้หลายคัน</span>
          <div class="foot-actions">
            <button type="button" class="button secondary" id="cust-reset">ล้างฟอร์ม</button>
            <button type="submit" class="button primary" id="cust-save">บันทึกเจ้าของรถ</button>
          </div>
        </div>
      </form>
    </section>

    <section id="veh-form-card" class="ops-card" hidden>
      <div class="ops-card-head">
        <div><h3>ผูกทะเบียนรถกับเจ้าของ</h3><p>เหลือทะเบียนที่ยังไม่ผูก ${fmt(unassigned_plates.length, 0)} คัน</p></div>
        <button type="button" class="icon-button" id="close-veh-form" aria-label="ปิดฟอร์ม"><svg class="ico"><use href="#i-close"/></svg></button>
      </div>
      <form id="vehicle-form">
        <div class="ops-card-body">
          <div class="form-grid cols-4">
            <label>เจ้าของรถ *<select id="veh-owner" required><option value="">เลือกเจ้าของรถ</option>${customers.map(c => `<option value="${c.id}">${esc(c.name)}${c.family ? ' (' + esc(c.family) + ')' : ''}</option>`).join('')}</select></label>
            <label>ทะเบียนรถ *<input id="veh-plate" autocomplete="off" data-list="unassigned-plates" required maxlength="80" placeholder="เช่น ลย 11-5100"></label>
            <label>ชื่อคนขับประจำรถ<input id="veh-driver" maxlength="200" placeholder="เช่น นายบี (ลูกน้อง)"></label>
            <label>หมายเหตุรถ<input id="veh-note" maxlength="200" placeholder="ไม่บังคับ"></label>
          </div>
        </div>
        <div class="ops-card-foot">
          <span class="foot-note">ระบบจะคำนวณราคาบิลที่ตรงกับทะเบียนให้อัตโนมัติ</span>
          <div class="foot-actions"><button type="submit" class="button primary" id="veh-save">ผูกทะเบียนรถ</button></div>
        </div>
      </form>
    </section>

    <datalist id="cust-families">${families.map(f => `<option value="${esc(f)}"></option>`).join('')}</datalist>
    <datalist id="cust-locations">${locations.map(l => `<option value="${esc(l)}"></option>`).join('')}</datalist>
    <datalist id="unassigned-plates">${unassigned_plates.map(p => `<option value="${esc(p)}"></option>`).join('')}</datalist>

    <section class="ops-card">
      <div class="ops-card-head">
        <div><h2>รายชื่อเจ้าของรถและทะเบียน</h2><p>เรียงตามกลุ่มครอบครัวและชื่อเจ้าของ</p></div>
      </div>
      <div id="cust-list" class="ops-list"></div>
    </section>`;

  enhanceSelect('veh-owner');
  const resetCust = () => {
    $('customer-form').reset();
    $('cust-id').value = '';
    $('cust-save').textContent = 'บันทึกเจ้าของรถ';
    $('cust-drawer-title').textContent = 'เพิ่มรายชื่อเจ้าของรถ';
  };
  $('toggle-cust-form').onclick = () => {
    const show = $('cust-form-card').hidden;
    $('veh-form-card').hidden = true;
    $('cust-form-card').hidden = !show;
    if (show) { resetCust(); $('cust-name').focus(); }
  };
  $('close-cust-form').onclick = () => { $('cust-form-card').hidden = true; };
  $('toggle-veh-form').onclick = () => {
    const show = $('veh-form-card').hidden;
    $('cust-form-card').hidden = true;
    $('veh-form-card').hidden = !show;
    if (show) comboControls['veh-owner'].input.focus();
  };
  $('close-veh-form').onclick = () => { $('veh-form-card').hidden = true; };
  $('cust-reset').onclick = resetCust;

  const drawList = () => {
    const q = ($('cust-filter').value || '').trim().toLowerCase();
    const filtered = customers.filter(c => !q || [c.name, c.family, c.aliases, c.location, c.phone, c.note, ...c.vehicles.flatMap(v => [v.plate, v.driver_name])].join(' ').toLowerCase().includes(q));
    $('cust-count').textContent = q ? `${fmt(filtered.length, 0)} / ${fmt(customers.length, 0)} รายชื่อ` : `${fmt(customers.length, 0)} รายชื่อ`;
    $('cust-list').innerHTML = filtered.map(c =>
      `<div class="ops-row" style="align-items:flex-start"><div class="ops-row-main">
        <div class="ops-row-title"><span>${esc(c.name)}</span>${c.family ? `<span class="badge">${esc(c.family)}</span>` : ''}</div>
        <div class="ops-row-meta">${[c.location ? 'พื้นที่: ' + c.location : '', c.aliases ? 'ชื่อเรียก: ' + c.aliases : '', c.phone ? 'โทร: ' + c.phone : '', c.note].filter(Boolean).map(esc).join(' • ') || 'ยังไม่มีข้อมูลเพิ่มเติม'}</div>
        <div class="vehicle-chips">${c.vehicles.map(v => `<span class="chip">${esc(v.plate)}${v.driver_name ? ' • ' + esc(v.driver_name) : ''}<button type="button" class="chip-del" data-del-plate="${esc(v.plate)}" aria-label="ถอดทะเบียน ${esc(v.plate)}">×</button></span>`).join('') || '<span class="ops-row-meta">ยังไม่มีทะเบียนรถที่ผูกไว้</span>'}</div>
      </div><div class="ops-row-actions">
        <button type="button" class="button secondary" data-cust-edit="${c.id}">แก้ไข</button>
        <button type="button" class="button secondary" data-cust-del="${c.id}">ลบ</button>
      </div></div>`
    ).join('') || '<div class="ops-empty"><h3>ไม่พบรายชื่อเจ้าของรถ</h3><p>กดปุ่ม "+ เพิ่มเจ้าของรถ" ด้านบนเพื่อเพิ่มรายชื่อใหม่</p></div>';
  };
  drawList();
  $('cust-filter').oninput = drawList;

  $('customer-form').onsubmit = async e => {
    e.preventDefault();
    const id = $('cust-id').value ? Number($('cust-id').value) : null;
    let msg = 'บันทึกเจ้าของรถแล้ว';
    await operationAction(async () => {
      const r = await api('/api/customers', { id, name: $('cust-name').value, family: $('cust-family').value, aliases: $('cust-aliases').value, location: $('cust-location').value, phone: $('cust-phone').value, note: $('cust-note').value });
      await reloadViews();
      if (r.updated) msg = `บันทึกเจ้าของรถแล้ว • คำนวณราคาใหม่ ${fmt(r.updated, 0)} บิล`;
    }, msg);
  };

  $('vehicle-form').onsubmit = async e => {
    e.preventDefault();
    const payload = { customer_id: Number($('veh-owner').value), plate: $('veh-plate').value, driver_name: $('veh-driver').value, note: $('veh-note').value };
    try {
      const r = await api('/api/vehicles', payload);
      await loadOperations(); await reloadViews();
      const msg = `ผูกทะเบียนแล้ว • อัปเดต ${fmt(r.updated, 0)} บิล`;
      setOpsStatus(msg); toast(msg, 'success');
    } catch (err) {
      if (err.message.includes('ผูกอยู่กับ')) {
        const ok = await confirmDialog({ title: 'ย้ายทะเบียนรถ', body: `${err.message}\nต้องการย้ายทะเบียนนี้มาให้เจ้าของที่เลือกหรือไม่?`, confirmText: 'ย้ายทะเบียน' });
        if (ok) await operationAction(async () => { await api('/api/vehicles', { ...payload, allow_reassign: true }); await reloadViews(); }, 'ย้ายทะเบียนรถเรียบร้อยแล้ว');
      } else { setOpsStatus(err.message, true); toast(err.message, 'error'); }
    }
  };

  $('cust-list').onclick = async e => {
    const delPlate = e.target.closest('[data-del-plate]');
    if (delPlate) {
      const ok = await confirmDialog({ title: 'ถอดทะเบียนรถ', body: `ถอดทะเบียน ${delPlate.dataset.delPlate} ออกจากเจ้าของรายนี้?`, confirmText: 'ถอดทะเบียน', danger: true });
      if (ok) await operationAction(async () => { await api('/api/vehicles/delete', { plate: delPlate.dataset.delPlate }); await reloadViews(); }, 'ถอดทะเบียนรถแล้ว');
      return;
    }
    const edit = e.target.closest('[data-cust-edit]');
    if (edit) {
      const c = customers.find(x => x.id === Number(edit.dataset.custEdit));
      if (!c) return;
      $('veh-form-card').hidden = true;
      $('cust-form-card').hidden = false;
      $('cust-drawer-title').textContent = 'แก้ไขเจ้าของรถ: ' + c.name;
      $('cust-id').value = c.id; $('cust-name').value = c.name; $('cust-family').value = c.family;
      $('cust-aliases').value = c.aliases; $('cust-location').value = c.location; $('cust-phone').value = c.phone; $('cust-note').value = c.note;
      $('cust-save').textContent = 'บันทึกการแก้ไข';
      $('cust-name').focus();
      $('cust-form-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      return;
    }
    const del = e.target.closest('[data-cust-del]');
    if (del) {
      const ok = await confirmDialog({ title: 'ลบเจ้าของรถ', body: 'ลบเจ้าของรถรายนี้? ทะเบียนรถและราคาเฉพาะรายของคนนี้จะถูกลบด้วย', confirmText: 'ลบเจ้าของรถ', danger: true });
      if (ok) await operationAction(async () => { await api('/api/customers/delete', { id: Number(del.dataset.custDel) }); await reloadViews(); }, 'ลบเจ้าของรถแล้ว');
    }
  };
}

function renderPurchaseRates(root, { rates, stations, customers = [], families = [], locations = [] }) {
  const stationNames = Object.fromEntries(stations.map(s => [s.code, s.name]));
  root.innerHTML = `<section class="ops-card">
      <div class="ops-card-head">
        <div><h2>ตั้งราคาจ่ายชาวไร่</h2><p>ลำดับการคิดราคา: ราคาเฉพาะบิล → เจ้าของรถ → ครอบครัว → พื้นที่ → ราคากลาง</p></div>
      </div>
      <form id="purchase-form">
        <div class="ops-card-body">
          <div class="form-grid cols-4">
            <label class="span-2">กลุ่มเป้าหมาย
              <select id="purchase-target-type">
                <option value="">ทุกราย (ราคากลาง)</option>
                <option value="customer">เฉพาะเจ้าของรถ</option>
                <option value="family">เฉพาะครอบครัว / กลุ่ม</option>
                <option value="location">เฉพาะพื้นที่ / จังหวัด-อำเภอ</option>
              </select>
            </label>
            <label id="purchase-target-customer-wrap" class="span-2" hidden>เลือกเจ้าของรถ
              <select id="purchase-target-customer"><option value="">เลือกเจ้าของรถ</option>${customers.map(c => `<option value="${c.id}">${esc(c.name)}${c.family ? ' (' + esc(c.family) + ')' : ''}${c.location ? ' • ' + esc(c.location) : ''}</option>`).join('')}</select>
            </label>
            <label id="purchase-target-family-wrap" class="span-2" hidden>ครอบครัว / กลุ่ม
              <input id="purchase-target-family" type="text" autocomplete="off" data-list="purchase-families" maxlength="120" placeholder="เช่น บ้านเสี่ยสมชาย">
            </label>
            <label id="purchase-target-location-wrap" class="span-2" hidden>พื้นที่ / จังหวัด-อำเภอ
              <input id="purchase-target-location" type="text" autocomplete="off" data-list="purchase-locations" maxlength="120" placeholder="เช่น อ.ด่านซ้าย จ.เลย">
            </label>
            <label>เริ่มมีผล (เวลาไทย) *<input id="purchase-start" type="text" required></label>
            <label>ราคา (บาท / ตัน) *<input id="purchase-price" type="number" min="0.01" step="0.01" required placeholder="เช่น 1000"></label>
            <label>รหัสสถานี<input id="purchase-station" type="text" autocomplete="off" data-list="purchase-stations" maxlength="3" placeholder="ทุกสถานี"></label>
            <label>เกรดอ้อย<input id="purchase-grade" type="text" maxlength="30" placeholder="ทุกเกรด"></label>
          </div>
          <datalist id="purchase-stations">${stations.map(s => `<option value="${esc(s.code)}" label="${esc(s.name)}"></option>`).join('')}</datalist>
          <datalist id="purchase-families">${families.map(f => `<option value="${esc(f)}"></option>`).join('')}</datalist>
          <datalist id="purchase-locations">${locations.map(l => `<option value="${esc(l)}"></option>`).join('')}</datalist>
        </div>
        <div class="ops-card-foot">
          <span class="foot-note">หากเรตสถานีและเกรดทับกันในกลุ่มเดียวกัน ให้ตั้งเรตที่ระบุทั้งสถานีและเกรด</span>
          <div class="foot-actions">
            <button type="reset" class="button secondary">ล้างฟอร์ม</button>
            <button type="submit" class="button primary" id="purchase-save">บันทึกราคา</button>
          </div>
        </div>
      </form>
    </section>

    <section class="ops-card">
      <div class="ops-card-head">
        <div><h3>รายการราคาที่ตั้งไว้</h3><p>เรียงตามวันเวลาเริ่มมีผลล่าสุด</p></div>
        <span class="badge neutral">${fmt(rates.length, 0)} รายการ</span>
      </div>
      <div class="ops-list">${rates.map(r =>
        `<div class="ops-row">
          <div class="rate-price-pill">${fmt(r.price)} บ./ตัน</div>
          <div class="ops-row-main">
            <div class="ops-row-title">
              <span class="badge ${r.target_type ? '' : 'neutral'}">${esc(targetTypeLabels[r.target_type])}${r.target_type ? ': ' + esc(r.target_label) : ''}</span>
              <span>${esc(stationNames[r.station_code] || r.station_code || 'ทุกสถานี')}</span>
              <span class="badge neutral">${r.grade ? 'เกรด ' + esc(r.grade) : 'ทุกเกรด'}</span>
            </div>
            <div class="ops-row-meta">เริ่มมีผล ${esc(stamp(r.starts_at))}</div>
          </div>
          <div class="ops-row-actions">
            <button type="button" class="button secondary" data-purchase-edit="${r.id}">แก้ราคา</button>
            <button type="button" class="button secondary" data-purchase-del="${r.id}">ลบ</button>
          </div>
        </div>`
      ).join('') || '<div class="ops-empty"><h3>ยังไม่มีราคาจ่ายชาวไร่</h3><p>ตั้งราคากลางด้านบนเพื่อให้ระบบคำนวณยอดจ่ายอัตโนมัติ</p></div>'}</div>
    </section>`;

  const syncTarget = () => {
    const t = $('purchase-target-type').value;
    $('purchase-target-customer-wrap').hidden = t !== 'customer';
    $('purchase-target-family-wrap').hidden = t !== 'family';
    $('purchase-target-location-wrap').hidden = t !== 'location';
  };
  enhanceSelect('purchase-target-type', { searchable: false });
  enhanceSelect('purchase-target-customer');
  enhanceDateTime('purchase-start');
  $('purchase-target-type').onchange = syncTarget;
  $('purchase-form').onreset = () => setTimeout(syncTarget, 0);

  root.querySelectorAll('[data-purchase-edit]').forEach(button => {
    button.onclick = () => {
      const rule = rates.find(rate => rate.id === Number(button.dataset.purchaseEdit));
      $('purchase-target-type').value = rule.target_type || ''; syncTarget();
      if (rule.target_type === 'customer') $('purchase-target-customer').value = rule.target_value;
      if (rule.target_type === 'family') $('purchase-target-family').value = rule.target_value;
      if (rule.target_type === 'location') $('purchase-target-location').value = rule.target_value;
      $('purchase-start').value = rule.starts_at;
      $('purchase-price').value = rule.price;
      $('purchase-station').value = rule.station_code;
      $('purchase-grade').value = rule.grade;
      syncControls($('purchase-form'));
      $('purchase-price').focus();
      $('purchase-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };
  });

  root.querySelectorAll('[data-purchase-del]').forEach(button => {
    button.onclick = async () => {
      const ok = await confirmDialog({ title: 'ลบรายการราคาจ่าย', body: 'ลบรายการราคานี้? บิลที่ได้รับผลกระทบจะถูกคำนวณราคาใหม่', confirmText: 'ลบราคา', danger: true });
      if (!ok) return;
      let msg = 'ลบราคาแล้ว';
      await operationAction(async () => {
        const r = await api('/api/purchase-rates/delete', { id: Number(button.dataset.purchaseDel) });
        await reloadViews();
        msg = `ลบราคาแล้ว • อัปเดต ${fmt(r.updated, 0)} บิล`;
      }, msg);
    };
  });

  $('purchase-form').onsubmit = async event => {
    event.preventDefault();
    const target_type = $('purchase-target-type').value;
    const target_value = target_type === 'customer' ? $('purchase-target-customer').value : target_type === 'family' ? $('purchase-target-family').value : target_type === 'location' ? $('purchase-target-location').value : '';
    const data = { target_type, target_value, starts_at: $('purchase-start').value, price: $('purchase-price').value, station_code: $('purchase-station').value, grade: $('purchase-grade').value };
    $('purchase-save').disabled = true;
    setOpsStatus('กำลังบันทึกราคาและตรวจบิลที่ได้รับผลกระทบ…');
    try {
      const result = await api('/api/purchase-rates', data);
      await loadOperations(); await reloadViews();
      const msg = `บันทึกราคาแล้ว • อัปเดต ${fmt(result.updated, 0)} บิล`;
      setOpsStatus(msg); toast(msg, 'success');
    } catch (error) { setOpsStatus(error.message, true); toast(error.message, 'error'); }
    finally { if ($('purchase-save')) $('purchase-save').disabled = false; }
  };
}

const billActions = {
  update: 'แก้ไขรายการ', bulk_update: 'แก้ราคาหลายบิล', payment: 'บันทึกสถานะจ่าย',
  office_update: 'อัปเดตตามไฟล์สำนักงาน', reprice: 'คำนวณราคาจ่ายใหม่', recheck: 'ตรวจข้อมูล',
  paper_time: 'บันทึกเวลาจากบิลกระดาษ', restore_entry: 'คืนรายการ', manual_price: 'ตั้งราคาเฉพาะบิล'
};

async function openDetail(id) {
  detailId = id;
  const dialog = $('detail-dialog');
  if (!dialog.open) dialog.showModal();
  $('detail-content').innerHTML = '<div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-card"></div>';
  try {
    const [{ entry: r, history }, custData] = await Promise.all([
      api('/api/detail?' + new URLSearchParams({ id })),
      viewOnly ? Promise.resolve(null) : api('/api/customers').catch(() => null)
    ]);
    if (detailId !== id) return;
    const snap = r.payment_snapshot, owner = r.owner, plate = String(r.data[6] || '').trim();
    const fields = [
      ['โควตา', r.data[0]], ['ทะเบียน', plate || '—'],
      ['เจ้าของรถ', owner ? owner.name : 'ยังไม่ผูกทะเบียน'],
      ...(owner?.family ? [['ครอบครัว / กลุ่ม', owner.family]] : []),
      ...(owner?.aliases ? [['ชื่อเรียก / เจ๊-เสี่ย', owner.aliases]] : []),
      ...(owner?.location ? [['พื้นที่', owner.location]] : []),
      ...(owner?.driver_name ? [['คนขับประจำรถ', owner.driver_name]] : []),
      ['เกรด', gradeLabel(r.data[3])], ['น้ำหนัก', fmt(r.data[4]) + ' ตัน'], ['CCS', fmt(r.data[5])],
      ['ราคา / ตัน', r.price > 0 ? fmt(r.price) : '—'], ['ค่าน้ำมัน', fmtAmount(r.data[7])], ['เบรค', fmt(r.brake)],
      ['ยอดคำนวณล่าสุด', fmtAmount(r.current_amount)], ['ราคาโรงงาน', fmtAmount(r.factory_price)], ['เงินโรงงาน', fmtAmount(r.factory_money)]
    ];
    if (r.paid) fields.push(['ยอดจ่ายจริง', fmtAmount(r.paid_amount)], ['ส่วนต่างหลังจ่าย', fmtAmount(r.difference)]);
    const showPaperTime = r.workflow && (r.status === 'รอเวลาออกบิล' || r.issued_at) && !['ไม่พบข้อมูล', 'รอตรวจบิลซ้ำ'].includes(r.status);
    const canPay = r.status === 'OK' && r.price > 0 && r.current_amount != null;
    const paymentLabel = r.payment_review ? 'รอยืนยันยอดเดิม' : r.paid ? 'จ่ายแล้ว' : 'ยังไม่จ่าย';
    const rateHint = r.manual_price != null
      ? `ราคาเฉพาะบิล ${fmt(r.manual_price)} บาท/ตัน${r.manual_note ? ' • ' + r.manual_note : ''}`
      : (r.purchase_rate ? `เรตเริ่มมีผล ${stamp(r.purchase_rate.starts_at)}${r.purchase_rate.target_type ? ' • ' + targetTypeLabels[r.purchase_rate.target_type] + ': ' + r.purchase_rate.target_label : ' • ราคากลาง'}` : '');
    const canBind = !viewOnly && custData && plate && plate !== 'ไม่มีทะเบียน';

    $('detail-content').innerHTML =
      `<h3 class="detail-bill-title">${esc(r.bill)}</h3>` +
      `<p>${esc(r.station)} • ${esc(r.data[2])}${r.issued_at ? ' • เวลา ' + esc(r.issued_at.slice(11)) + ' จากบิลกระดาษ' : ''}</p>` +
      `<p style="margin-top:8px">${statusBadge(r.status)} ${r.hold_reason ? esc(r.hold_reason) : ''}</p>` +
      `${rateHint ? `<p class="hint">${esc(rateHint)}</p>` : ''}` +
      `<div class="preview-grid detail-grid">${fields.map(([k, v]) => `<div><small>${esc(k)}</small><strong>${esc(v)}</strong></div>`).join('')}<div><small>กำไร / ขาดทุน</small>${profitCell(r.profit)}</div></div>` +
      `${snap?.weight != null ? `<p class="hint">ข้อมูล ณ วันที่จ่าย • ราคา ${fmt(snap.price)} บาท/ตัน • น้ำหนัก ${fmt(snap.weight)} ตัน • น้ำมัน ${fmt(snap.oil)} บาท • เบรค ${fmt(snap.brake)} บาท</p>` : ''}` +
      `${canBind ? `<details class="inline-bind" ${owner ? '' : 'open'}><summary>${owner ? 'เปลี่ยนเจ้าของ / แก้คนขับของทะเบียน ' + esc(plate) : 'ผูกทะเบียน ' + esc(plate) + ' กับเจ้าของรถ'}</summary>
        <form id="detail-bind-form" class="workflow-fields">
          <label>เลือกเจ้าของรถ<select id="bind-owner"><option value="__new__">+ เพิ่มเจ้าของรถใหม่</option>${custData.customers.map(c => `<option value="${c.id}" ${owner?.id === c.id ? 'selected' : ''}>${esc(c.name)}${c.family ? ' (' + esc(c.family) + ')' : ''}${c.location ? ' • ' + esc(c.location) : ''}</option>`).join('')}</select></label>
          <label id="bind-new-name-wrap">ชื่อเจ้าของรถใหม่<input id="bind-new-name" maxlength="120" placeholder="เช่น เสี่ยสมชาย"></label>
          <label id="bind-new-family-wrap">ครอบครัว / กลุ่ม<input id="bind-new-family" autocomplete="off" data-list="bind-families" maxlength="200" placeholder="เช่น บ้านเสี่ยสมชาย"></label>
          <label id="bind-new-aliases-wrap">ชื่อเรียก / เจ๊-เสี่ย<input id="bind-new-aliases" maxlength="200" placeholder="เช่น เจ๊แดง, เสี่ยชาย"></label>
          <label id="bind-new-loc-wrap">พื้นที่ / จังหวัด-อำเภอ<input id="bind-new-loc" autocomplete="off" data-list="bind-locs" maxlength="200" placeholder="เช่น อ.ด่านซ้าย จ.เลย"></label>
          <label>คนขับประจำรถ<input id="bind-driver" maxlength="200" value="${esc(owner?.driver_name || '')}" placeholder="ไม่บังคับ"></label>
          <div class="workflow-actions"><button type="submit" class="button primary">บันทึกและคำนวณราคา</button></div>
        </form>
        <datalist id="bind-families">${custData.families.map(f => `<option value="${esc(f)}"></option>`).join('')}</datalist>
        <datalist id="bind-locs">${custData.locations.map(l => `<option value="${esc(l)}"></option>`).join('')}</datalist>
      </details>` : ''}` +
      `${!viewOnly && showPaperTime ? `<form id="paper-form" class="workflow-actions"><label>เวลาออกบิลจากบิลกระดาษ <input id="paper-clock" type="text" data-time inputmode="numeric" pattern="([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?" placeholder="ชช:นน" required value="${esc(r.issued_at?.slice(11))}"></label><button type="submit" class="button secondary">บันทึกเวลา</button></form>` : ''}` +
      `<p style="margin-top:14px"><strong>${paymentLabel}${r.paid_date ? ' • ' + esc(isoToDisplay(r.paid_date)) : ''}</strong></p>` +
      `${!viewOnly && (r.paid || canPay) ? `<form id="payment-form" class="payment-controls">
        ${!r.paid || r.payment_review ? `<label>วันที่จ่าย<input id="payment-date" type="text" value="${isoToDisplay(r.paid_date || dateToday())}"></label>` : ''}
        ${r.payment_review ? `<label>ยอดจ่ายจริงจากหลักฐาน<input id="payment-verified" type="number" min="0" step="0.01" required></label>` : ''}
        <button type="submit" class="button ${r.paid && !r.payment_review ? 'secondary' : 'primary'}" id="payment-save">${r.payment_review ? 'ยืนยันยอดจ่ายเดิม' : r.paid ? 'ยกเลิกสถานะจ่ายแล้ว' : 'ยืนยันว่าจ่าย ' + fmt(r.current_amount) + ' บาท'}</button>
      </form>` : ''}` +
      `<p id="payment-message" role="status" aria-live="polite"></p><h3 class="detail-section-title">ประวัติบิล</h3>` +
      `${history.map(h => renderBillHistory(h)).join('') || '<p>ยังไม่มีการแก้ไข</p>'}`;

    if ($('payment-date')) enhanceDate('payment-date');
    if ($('detail-bind-form')) {
      enhanceSelect('bind-owner');
      const syncBind = () => {
        const isNew = $('bind-owner').value === '__new__';
        for (const w of ['bind-new-name-wrap', 'bind-new-family-wrap', 'bind-new-aliases-wrap', 'bind-new-loc-wrap']) $(w).hidden = !isNew;
        $('bind-new-name').required = isNew;
      };
      $('bind-owner').onchange = syncBind; syncBind();
      $('detail-bind-form').onsubmit = async event => {
        event.preventDefault();
        await detailAction(id, event.submitter, async () => {
          let cid = $('bind-owner').value;
          if (cid === '__new__') {
            const created = await api('/api/customers', { name: $('bind-new-name').value, family: $('bind-new-family').value, aliases: $('bind-new-aliases').value, location: $('bind-new-loc').value });
            cid = created.customer.id;
          }
          await api('/api/vehicles', { plate, customer_id: Number(cid), driver_name: $('bind-driver').value, allow_reassign: true });
        }, 'ผูกทะเบียนและคำนวณราคาใหม่แล้ว');
      };
    }
    if ($('paper-form')) {
      $('paper-form').onsubmit = async event => {
        event.preventDefault();
        await detailAction(id, event.submitter, () => api('/api/entries/issued-time', { id, bill_date: r.bill_date, time: $('paper-clock').value }), 'บันทึกเวลาออกบิลแล้ว');
      };
    }
    if ($('payment-form')) {
      $('payment-form').onsubmit = async event => {
        event.preventDefault();
        const paid = !r.paid || r.payment_review;
        if (!paid) {
          const ok = await confirmDialog({ title: 'ยกเลิกสถานะจ่ายแล้ว', body: `ยืนยันยกเลิกสถานะจ่ายแล้วของบิล ${r.bill}?`, confirmText: 'ยกเลิกสถานะจ่าย', danger: true });
          if (!ok) return;
        }
        const date = calendarControls['payment-date']?.getIso();
        await detailAction(id, event.submitter, () => api('/api/payment', { id, paid, date, expected_amount: r.current_amount, verified_amount: $('payment-verified')?.value }), paid ? 'บันทึกสถานะจ่ายแล้ว' : 'ยกเลิกสถานะจ่ายแล้ว');
      };
    }
  } catch (error) {
    if (detailId === id) $('detail-content').textContent = error.message;
  }
}

function renderBillHistory(history) {
  const before = JSON.parse(history.before_data || 'null'), after = JSON.parse(history.after_data || 'null');
  const changes = [];
  if (history.action === 'paper_time') changes.push('เวลา ' + (after.issued_at?.slice(11) || '—') + ' จากบิลกระดาษ');
  if (['office_update', 'reprice', 'recheck', 'update', 'manual_price'].includes(history.action) && before && after) {
    for (const [key, label] of [['status', 'สถานะ'], ['price', 'ราคา'], ['brake', 'เบรค'], ['station', 'สถานี'], ['manual_note', 'หมายเหตุราคา']]) {
      if (before[key] !== after[key]) changes.push(`${label} ${before[key] ?? 'ว่าง'} → ${after[key] ?? 'ว่าง'}`);
    }
    const old = JSON.parse(before.data), latest = JSON.parse(after.data);
    for (const [index, label] of [[2, 'วันที่'], [3, 'เกรด'], [4, 'น้ำหนัก'], [7, 'ค่าน้ำมัน'], [8, 'ลิตร']]) {
      if (old[index] !== latest[index]) changes.push(`${label} ${old[index] ?? 'ว่าง'} → ${latest[index] ?? 'ว่าง'}`);
    }
  }
  if (history.action === 'payment' && after?.paid_amount != null) changes.push('ยอดจ่าย ' + fmt(after.paid_amount) + ' บาท');
  return `<p style="padding:6px 0;border-bottom:1px solid var(--line-subtle);font-size:12px">${esc(localStamp(history.created))} • <strong>${esc(billActions[history.action] || history.action)}</strong>${changes.length ? ' • ' + esc(changes.join(' • ')) : ''}</p>`;
}

async function detailAction(id, button, action, okText = 'บันทึกเรียบร้อย') {
  if (button) button.disabled = true;
  try { await action(); await openDetail(id); await reloadViews(); toast(okText, 'success'); }
  catch (error) { $('payment-message').textContent = error.message; toast(error.message, 'error'); }
  finally { if (button) button.disabled = false; }
}

$('issues-rows').onclick = e => { const b = e.target.closest('[data-detail]'); if (b) openDetail(Number(b.dataset.detail)); };

$('bulk-open').onclick = () => {
  bulkDraft = null; $('bulk-commit').hidden = true; $('bulk-preview').innerHTML = ''; $('bulk-message').textContent = '';
  options('bulk-station', state.stations, 'ทุกสถานี');
  options('bulk-grade', [...$('dash-grade').options].map(o => o.value).filter(Boolean), 'ทุกเกรด');
  $('bulk-station').value = station; syncCombo('bulk-station');
  $('bulk-dialog').showModal();
};

$('bulk-form').onsubmit = async e => {
  e.preventDefault();
  try {
    bulkDraft = {
      filters: { station: stationFilter('bulk-station'), start: calendarControls['bulk-start'].getIso(), end: calendarControls['bulk-end'].getIso(), grade: $('bulk-grade').value },
      price: $('bulk-price').value, brake: $('bulk-brake').value
    };
    if (bulkDraft.filters.start === null || bulkDraft.filters.end === null) throw Error('กรุณาตรวจวันที่');
    const r = await api('/api/bulk-price', bulkDraft);
    bulkDraft.signature = r.signature;
    const f = bulkDraft.filters;
    const filterChips = [
      stationText('bulk-station'),
      f.start || f.end ? `${f.start ? isoToDisplay(f.start) : 'เริ่มต้น'} – ${f.end ? isoToDisplay(f.end) : 'ล่าสุด'}` : 'ทุกช่วงวันที่',
      f.grade ? 'เกรด ' + gradeLabel(f.grade) : 'ทุกเกรด'
    ];
    const diff = r.after - r.before;
    $('bulk-preview').innerHTML = `<div class="bulk-summary">
      <div class="bulk-summary-chips">${filterChips.map(c => `<span class="badge">${esc(c)}</span>`).join('')}</div>
      <div class="bulk-summary-grid">
        <div><span>จำนวนบิลที่จะแก้</span><br><strong>${fmt(r.count, 0)} บิล</strong></div>
        <div><span>เปลี่ยนแปลงยอดจ่าย</span><br><strong class="${diff < 0 ? 'profit-negative' : 'profit-positive'}">${diff >= 0 ? '+' : ''}${fmt(diff)} บาท</strong></div>
        <div><span>เงินจ่ายเดิม → ใหม่</span><br><strong>${fmt(r.before)} → ${fmt(r.after)} บ.</strong></div>
        <div><span>กำไรเดิม → ใหม่</span><br><strong>${fmt(r.profit_before)} → ${fmt(r.profit_after)} บ.</strong></div>
      </div>
    </div>`;
    $('bulk-commit').hidden = !r.count;
    $('bulk-message').textContent = '';
  } catch (err) { $('bulk-message').textContent = err.message; }
};

for (const id of ['bulk-price', 'bulk-brake']) $(id).oninput = () => { bulkDraft = null; $('bulk-commit').hidden = true; };

$('bulk-commit').onclick = async () => {
  if (!bulkDraft) return;
  try {
    const r = await api('/api/bulk-price', { ...bulkDraft, commit: true });
    const msg = `แก้ไขราคา ${fmt(r.count, 0)} บิลแล้ว`;
    $('bulk-message').textContent = msg; toast(msg, 'success');
    $('bulk-commit').hidden = true; bulkDraft = null;
    await reloadViews();
  } catch (e) { $('bulk-message').textContent = e.message; toast(e.message, 'error'); }
};

for (const id of ['bulk-station', 'bulk-grade']) {
  enhanceSelect(id);
  $(id).addEventListener('change', () => { bulkDraft = null; $('bulk-commit').hidden = true; });
}
for (const id of ['bulk-start', 'bulk-end']) {
  enhanceDate(id);
  $(id).addEventListener('input', () => { bulkDraft = null; $('bulk-commit').hidden = true; });
}

let internetPoll;
function pollInternet() {
  clearTimeout(internetPoll);
  const delay = operationData?.sharing?.internet?.state === 'running' ? 5000 : 1500;
  internetPoll = setTimeout(async () => {
    if (operationTab !== 'sharing' || currentView !== 'operations') return;
    try {
      const info = await api('/api/sharing'), previous = operationData.sharing.internet;
      operationData.sharing = info;
      if (previous.state !== info.internet.state || previous.url !== info.internet.url || previous.error !== info.internet.error) renderOperations();
      else if (['starting', 'running'].includes(info.internet.state)) pollInternet();
    } catch (e) { setOpsStatus(e.message, true); }
  }, delay);
}
