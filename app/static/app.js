const $ = id => document.getElementById(id);
let viewOnly = false;
let token = '', station = '', quickFilter = '', page = 1, state = null, editing = null, busy = false;

try {
  const saved = JSON.parse(localStorage.getItem('cane-scan-defaults') || 'null');
  if (saved) $('brake').value = saved.brake;
} catch {}
$('brake').addEventListener('change', () => {
  try { localStorage.setItem('cane-scan-defaults', JSON.stringify({ brake: $('brake').value })); } catch {}
});

const fmt = (n, d = 2) => Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtAmount = value => value == null ? '—' : fmt(value);
const stamp = value => value ? isoToDisplay(value.slice(0, 10)) + ' ' + value.slice(11, 16) : '—';
const localStamp = utc => new Date(utc.replace(' ', 'T') + 'Z').toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function statusBadge(text) {
  const label = String(text || '');
  const cls = (label === 'OK' || label === 'จ่ายแล้ว')
    ? ''
    : (label === 'ไม่พบข้อมูล' || label === 'รอตรวจบิลซ้ำ')
      ? 'danger'
      : (label === 'รอยืนยันยอดเดิม' || label === 'รอเวลาออกบิล')
        ? 'info'
        : 'warning';
  return `<span class="status ${cls}">${esc(label)}</span>`;
}

function toast(text, type = 'info') {
  const stack = $('toast-stack');
  if (!stack || !text) return;
  while (stack.children.length >= 3) stack.firstElementChild.remove();
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = text;
  stack.appendChild(el);
  setTimeout(() => { el.remove(); }, 3400);
}

function confirmDialog({ title = 'ยืนยันการทำรายการ', body = '', confirmText = 'ยืนยัน', danger = false }) {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  const ok = $('confirm-ok'), cancel = $('confirm-cancel'), closeBtn = $('confirm-close');
  ok.textContent = confirmText;
  ok.className = 'button ' + (danger ? 'danger' : 'primary');
  return new Promise(resolve => {
    const finish = result => {
      ok.onclick = cancel.onclick = closeBtn.onclick = null;
      dialog.oncancel = null;
      if (dialog.open) dialog.close();
      resolve(result);
    };
    ok.onclick = () => finish(true);
    cancel.onclick = () => finish(false);
    closeBtn.onclick = () => finish(false);
    dialog.oncancel = e => { e.preventDefault(); finish(false); };
    dialog.showModal();
    (danger ? cancel : ok).focus();
  });
}

function syncFailedBadge(count) {
  const n = Number(count || 0);
  for (const id of ['failed-badge', 'failed-tab-badge']) {
    const el = $(id);
    if (el) { el.textContent = fmt(n, 0); el.hidden = n <= 0; }
  }
  const dot = $('header-alert-dot');
  if (dot) dot.hidden = n <= 0;
}

async function api(url, data) {
  const options = data === undefined
    ? {}
    : { method: 'POST', headers: { 'X-App-Token': token }, body: data instanceof FormData ? data : JSON.stringify(data) };
  if (data !== undefined && !(data instanceof FormData)) options.headers['Content-Type'] = 'application/json';
  const res = await fetch(url, options);
  let body;
  try { body = await res.json(); } catch { throw Error('โปรแกรมไม่ตอบสนอง กรุณาลองอีกครั้ง'); }
  if (res.status === 401) { location.href = '/login'; throw Error('กรุณาเข้าสู่ระบบใหม่'); }
  if (!res.ok) throw Error(body.error || 'เกิดข้อผิดพลาด');
  return body;
}

function message(text, error = false) {
  $('scan-message').textContent = text;
  $('scan-message').className = 'message ' + (error ? 'error' : 'success');
}

let refreshVersion = 0;
async function refresh() {
  const version = ++refreshVersion;
  const params = new URLSearchParams({ station, page, search: $('bill-search').value, order: $('sort').value, quick: quickFilter });
  const result = await api('/api/state?' + params);
  if (version !== refreshVersion) return;
  state = result;
  $('total-count').textContent = fmt(state.totals.count, 0);
  $('total-weight').innerHTML = fmt(state.totals.weight) + ' <em>ตัน</em>';
  $('total-money').innerHTML = fmt(state.totals.money) + ' <em>บาท</em>';
  $('station-count').textContent = state.stations.length;
  const headerStationBadge = $('header-station-badge');
  if (headerStationBadge) {
    headerStationBadge.textContent = state.stations.length;
    headerStationBadge.hidden = !state.stations.length;
  }
  const entriesStationLabel = $('entries-station-label');
  if (entriesStationLabel) entriesStationLabel.textContent = station || 'ทุกสถานี';
  const drawerAll = $('drawer-all-stations');
  if (drawerAll) drawerAll.classList.toggle('active', !station);
  syncFailedBadge(state.failed_count);
  $('list-title').textContent = station || 'รายการทั้งหมด';
  $('subtitle').textContent = station;
  $('subtitle').hidden = !station;
  $('all-stations').classList.toggle('active', !$('entries-view').hidden && !station);
  if (!$('entries-view').hidden && !station) $('all-stations').setAttribute('aria-current', 'page');
  else $('all-stations').removeAttribute('aria-current');
  renderStations();
  const ownerSub = o => o ? [o.name, o.family, o.location].filter(Boolean).join(' • ') : '';
  $('rows').innerHTML = state.entries.map(r =>
    `<tr>` +
    `<td><button type="button" class="station-link bill" data-detail="${r.id}">${esc(r.bill)}</button><small>โควตา ${esc(r.data[0])}</small></td>` +
    `<td>${esc(r.data[2])}<small class="station-cell" title="${esc(r.station)}">${esc(r.station)}</small></td>` +
    `<td>${esc(r.data[6])}${r.owner ? `<small title="${esc(ownerSub(r.owner))}">${esc(ownerSub(r.owner))}</small>` : ''}</td>` +
    `<td class="num">${fmt(r.data[4])}</td>` +
    `<td class="num">${fmt(r.data[5])}<small>เกรด ${esc(r.data[3])}</small></td>` +
    `<td class="num">${fmt(r.data[7])}<small>${fmt(r.data[8])} ลิตร</small></td>` +
    `<td class="num">${r.workflow && r.price === 0 ? '—' : fmt(r.price)}${r.manual_price != null ? '<small>เฉพาะบิล</small>' : ''}<small>เบรค ${fmt(r.brake)}</small></td>` +
    `<td class="num amount">${fmtAmount(r.amount)}${r.difference ? `<small>ส่วนต่าง ${fmt(r.difference)}</small>` : ''}</td>` +
    `<td class="num">${profitCell(r.profit)}</td>` +
    `<td>${statusBadge(r.status)}${r.payment_review ? '<small>รอยืนยันยอดเดิม</small>' : r.paid ? '<small>จ่ายแล้ว</small>' : ''}</td>` +
    `<td><div class="row-actions"><button type="button" class="row-button" data-edit="${r.id}" title="แก้ไขราคาและเบรค">แก้ไข</button>` +
    `${r.paid ? '' : `<button type="button" class="row-button delete" data-delete="${r.id}" aria-label="ลบบิล ${esc(r.bill)}" title="ลบรายการ"><svg class="ico" aria-hidden="true"><use href="#i-trash"/></svg></button>`}</div></td>` +
    `</tr>`
  ).join('');
  $('empty').hidden = state.entries.length > 0;
  if (!state.entries.length) {
    $('empty').querySelector('h3').textContent = state.db_count ? 'ยังไม่มีรายการที่ตรงกับมุมมองนี้' : 'เริ่มต้นรายการรับอ้อยของคุณ';
    $('empty').querySelector('p').textContent = state.db_count ? 'ยิงบาร์โค้ดเพื่อเพิ่มรายการ หรือลองเปลี่ยนตัวกรองและการค้นหา' : 'นำเข้าไฟล์ Excel แล้วสแกนบิลในช่องด้านบน';
    $('empty-import').hidden = !!state.db_count;
  }
  $('pagination-text').textContent = `${fmt(state.totals.count, 0)} รายการ • แสดงครั้งละ 100 รายการ`;
  $('page-label').textContent = `หน้า ${page}`;
  $('prev').disabled = page <= 1;
  $('next').disabled = page * 100 >= state.totals.count;
  $('database-info').textContent = state.source
    ? `${state.source} • ${fmt(state.db_count, 0)} บิล${state.office ? ' • ส่ง ' + stamp(state.office.sent_at) : ''}`
    : 'ยังไม่ได้โหลดฐานข้อมูล';
}

function renderStations() {
  const filter = $('station-search').value.toLowerCase();
  $('stations').innerHTML = state.stations.filter(s => s.toLowerCase().includes(filter)).map(s =>
    `<button type="button" class="station ${s === station ? 'active' : ''}" data-station="${esc(s)}" title="${esc(s)}"${s === station ? ' aria-current="page"' : ''}>${esc(s)}</button>`
  ).join('');
}

async function selectStation(s) { station = s; page = 1; await refresh(); $('barcode').focus(); }
$('all-stations').onclick = () => selectStation('').catch(e => message(e.message, true));
$('stations').onclick = e => { const b = e.target.closest('[data-station]'); if (b) selectStation(b.dataset.station).catch(err => message(err.message, true)); };
$('station-search').oninput = () => state && renderStations();

$('quick-filters').onclick = e => {
  const chip = e.target.closest('[data-quick]');
  if (!chip) return;
  quickFilter = chip.dataset.quick;
  page = 1;
  $('quick-filters').querySelectorAll('[data-quick]').forEach(btn => {
    const active = btn.dataset.quick === quickFilter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  refresh().catch(err => message(err.message, true));
};

function renderScanPreview(r) {
  const d = r.data || [], label = r.saved ? 'ลงรายการแล้ว' : 'บันทึกการรับบิลแล้ว';
  $('scan-preview').hidden = false;
  const fields = [
    ['สถานี', r.station], ['วันที่ออกบิล', d[2]], ['ทะเบียนรถ', d[6] || '—'],
    ['เจ้าของรถ', r.owner ? [r.owner.name, r.owner.family].filter(Boolean).join(' • ') : 'ยังไม่ผูกทะเบียน'],
    ...(r.owner?.location ? [['พื้นที่', r.owner.location]] : []),
    ['น้ำหนักสุทธิ', fmt(d[4]) + ' ตัน'],
    ['ราคา / ตัน', r.price > 0 ? fmt(r.price) + ' บาท' : '—'],
    ['ค่าน้ำมัน', fmtAmount(d[7])], ['เบรค', fmt(r.brake)], ['ยอดเงินจ่าย', fmtAmount(r.amount)]
  ];
  const actionLabel = r.status === 'รอเวลาออกบิล'
    ? 'กรอกเวลาออกบิล'
    : (!r.owner && d[6] && d[6] !== 'ไม่มีทะเบียน' ? 'ดูรายละเอียด / ผูกทะเบียนรถ' : 'ดูรายละเอียดบิล');
  $('scan-preview').innerHTML =
    `<div class="preview-head"><div><span>${label}</span><strong>${esc(r.bill)}</strong></div>` +
    `${statusBadge(r.paid ? (r.payment_review ? 'รอยืนยันยอดเดิม' : 'จ่ายแล้ว') : r.status)}</div>` +
    `<div class="preview-grid">${fields.map(([k, v]) => `<div><small>${k}</small><strong>${esc(v)}</strong></div>`).join('')}</div>` +
    `${r.hold_reason ? `<p class="hint">${esc(r.hold_reason)}</p>` : ''}` +
    `<button type="button" class="button secondary" data-detail="${r.id}">${actionLabel}</button>`;
}

let scanQueue=[], queuedBills = new Set();
function parseBillInput(raw) {
  let str = String(raw || '').trim();
  if (str.includes('?') || /^https?:/i.test(str)) {
    const match = str.match(/[?&]n=([^&]+)/i);
    if (match && match[1]) {
      try { str = decodeURIComponent(match[1]).trim(); }
      catch { str = match[1].replace(/%2F/gi, '/').trim(); }
    }
  }
  return str.toUpperCase();
}
async function processBarcode() {
  const input = $('barcode'), bill = parseBillInput(input.value);
  if (!/^[^/\s]+\/[^/\s]+$/.test(bill)) { message('กรุณาตรวจรูปแบบเลขบิลและกด Enter', true); input.select(); return; }
  input.value = '';
  if (queuedBills.has(bill)) { message(`บิล ${bill} กำลังอยู่ในคิวแล้ว`); return; }
  queuedBills.add(bill);
  scanQueue.push({ bill, brake: $('brake').value });
  const badge = $('scan-queue-badge');
  if (badge) { badge.textContent = `คิวรอ ${scanQueue.length}`; badge.hidden = false; }
  drainScans();
}
async function drainScans() {
  if (busy) return;
  busy = true;
  const flash = cls => {
    const panel = $('scan-panel');
    if (!panel || !panel.classList) return;
    panel.classList.remove('flash-ok', 'flash-err');
    panel.classList.add(cls);
    setTimeout(() => panel.classList.remove(cls), 450);
  };
  try {
    while (scanQueue.length) {
      const job = scanQueue.shift();
      const badge = $('scan-queue-badge');
      if (badge) { badge.textContent = `คิวรอ ${scanQueue.length}`; badge.hidden = scanQueue.length === 0; }
      message(`กำลังบันทึก ${job.bill} • คิวรอ ${scanQueue.length} บิล`);
      try {
        const r = await api('/api/scan', job);
        renderScanPreview(r);
        station = r.station; page = 1; $('bill-search').value = '';
        flash(r.status === 'OK' ? 'flash-ok' : 'flash-err');
        message(`${r.bill} • ${r.saved ? 'เปิดรายการเดิม' : r.status === 'OK' ? 'บันทึกแล้ว' : r.status} • คิวรอ ${scanQueue.length} บิล`, r.status !== 'OK');
        if (r.saved) openDetail(r.id);
        await refresh().catch(error => message(`บันทึก ${r.bill} แล้ว • โหลดรายการใหม่ไม่สำเร็จ: ${error.message}`, true));
      } catch (error) {
        flash('flash-err');
        message(`${job.bill}: ${error.message} • ดูได้ในบิลยิงไม่สำเร็จ`, true);
      } finally {
        queuedBills.delete(job.bill);
      }
    }
  } finally {
    busy = false;
    const badge = $('scan-queue-badge');
    if (badge) badge.hidden = true;
  }
}
$('scan-form').onsubmit = e => { e.preventDefault(); processBarcode(); $('barcode').focus(); };
$('barcode').onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    $('scan-form').requestSubmit();
  }
};
$('scan-preview').onclick = e => { const button = e.target.closest('[data-detail]'); if (button) openDetail(Number(button.dataset.detail)); };
let searchTimer;
$('bill-search').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { page = 1; refresh().catch(e => message(e.message, true)); }, 200); };
$('sort').onchange = () => { page = 1; refresh().catch(e => message(e.message, true)); };
$('prev').onclick = () => { page--; refresh().catch(e => message(e.message, true)); };
$('next').onclick = () => { page++; refresh().catch(e => message(e.message, true)); };

let importDraft, importBusy = false;
const changeLabels = { added: 'บิลใหม่', changed: 'บิลที่แก้', missing: 'บิลที่หาย' };
function resetImportPreview() {
  importDraft = null;
  $('import-diff').hidden = true;
  $('import-confirm').hidden = true;
  $('import-message').textContent = '';
}
function showImport() { resetImportPreview(); $('import-dialog').showModal(); }
$('import-open').onclick = showImport;
$('empty-import').onclick = showImport;

document.querySelectorAll('.close-dialog').forEach(b => {
  b.onclick = () => {
    const dialog = b.closest('dialog');
    if (dialog?.id === 'import-dialog' && importBusy) return;
    dialog?.close();
  };
});
$('import-dialog').addEventListener('cancel', event => { if (importBusy) event.preventDefault(); });
for (const id of ['excel-file', 'office-sent-at']) $(id).addEventListener('input', resetImportPreview);

$('excel-file').addEventListener('change', e => { $('excel-file-name').textContent = e.target.files[0]?.name || 'เลือกหรือลากไฟล์มาวาง'; });

function lockImport(locked) {
  importBusy = locked;
  $('import-form').inert = locked;
  for (const id of ['excel-file', 'office-sent-at', 'import-submit', 'import-confirm', 'import-prev', 'import-next']) $(id).disabled = locked;
  $('import-counts').querySelectorAll('button').forEach(button => { button.disabled = locked; });
  if (!locked && importDraft) {
    $('import-prev').disabled = importDraft.page <= 1;
    $('import-next').disabled = importDraft.page >= importDraft.pages;
  }
}

function renderImportPage(pageData) {
  Object.assign(importDraft, pageData);
  $('import-diff').hidden = false;
  $('import-confirm').hidden = false;
  for (const button of $('import-counts').querySelectorAll('button')) {
    const kind = button.dataset.kind;
    button.textContent = `${changeLabels[kind]} ${fmt(importDraft.counts[kind], 0)}`;
    button.setAttribute('aria-pressed', String(kind === pageData.kind));
    button.classList.toggle('primary', kind === pageData.kind);
    button.classList.toggle('secondary', kind !== pageData.kind);
  }
  $('import-changes').innerHTML = pageData.items.map(item =>
    `<li><strong>${esc(item.bill)}</strong> <small>${esc(item.station)}</small>` +
    `${item.fields.map(field => `<div>${esc(field.field)} <s>${esc(field.before ?? 'ว่าง')}</s> → ${esc(field.after ?? 'ว่าง')}</div>`).join('')}</li>`
  ).join('') || '<li>ไม่มีบิลในกลุ่มนี้</li>';
  $('import-page').textContent = `หน้า ${pageData.page} / ${pageData.pages}`;
}

$('import-form').onsubmit = async e => {
  e.preventDefault();
  if (importBusy) return;
  const data = new FormData(e.currentTarget);
  resetImportPreview(); lockImport(true);
  $('import-message').textContent = 'กำลังอ่าน Excel และเปรียบเทียบกับฐานกลาง…';
  try {
    const result = await api('/api/import/preview', data);
    if (result.already_imported) { $('import-message').textContent = `ไฟล์นี้เคยนำเข้าแล้ว • ${result.name} • ${stamp(result.sent_at)}`; return; }
    importDraft = { ...result };
    renderImportPage(result);
    const warnings = [
      result.counts.missing ? 'บิลที่หายจะถูกพักไว้ตรวจสอบ' : '',
      result.duplicates ? `รวมแถวซ้ำที่ข้อมูลตรงกัน ${fmt(result.duplicates, 0)} แถว` : '',
      result.previous?.sent_at === result.sent_at ? 'เวลาส่งตรงกับรอบล่าสุด ตรวจให้แน่ใจว่าเป็นไฟล์แก้ไข' : ''
    ];
    $('import-message').textContent = [result.name, stamp(result.sent_at), `${fmt(result.bills, 0)} บิล`, ...warnings].filter(Boolean).join(' • ');
  } catch (error) { $('import-message').textContent = error.message; }
  finally { lockImport(false); }
};

async function loadImportPage(kind, number) {
  if (importBusy || !importDraft) return;
  lockImport(true);
  try { renderImportPage(await api('/api/import/preview?' + new URLSearchParams({ token: importDraft.token, kind, page: number }))); }
  catch (error) { resetImportPreview(); $('import-message').textContent = error.message; }
  finally { lockImport(false); }
}

$('import-counts').onclick = e => { const button = e.target.closest('[data-kind]'); if (button) loadImportPage(button.dataset.kind, 1); };
$('import-prev').onclick = () => loadImportPage(importDraft.kind, importDraft.page - 1);
$('import-next').onclick = () => loadImportPage(importDraft.kind, importDraft.page + 1);
$('import-confirm').onclick = async () => {
  if (importBusy || !importDraft) return;
  lockImport(true);
  $('import-message').textContent = 'กำลังบันทึกข้อมูลกลางและตรวจรายการที่ได้รับผลกระทบ…';
  try {
    const result = await api('/api/import', { token: importDraft.token });
    station = ''; page = 1;
    $('import-dialog').close();
    const msg = `นำเข้า ${fmt(result.bills, 0)} บิล • อัปเดตรายการที่เคยยิง ${fmt(result.updated, 0)} บิล`;
    message(msg); toast(msg, 'success');
    await refresh().catch(error => message(`นำเข้าสำเร็จ • โหลดรายการใหม่ไม่สำเร็จ: ${error.message}`, true));
    $('barcode').focus();
  } catch (error) { resetImportPreview(); $('import-message').textContent = error.message; }
  finally { lockImport(false); }
};

$('rows').onclick = async e => {
  const detail = e.target.closest('[data-detail]');
  if (detail) { openDetail(Number(detail.dataset.detail)); return; }
  const edit = e.target.closest('[data-edit]'), del = e.target.closest('[data-delete]');
  if (edit) {
    editing = state.entries.find(r => r.id === Number(edit.dataset.edit));
    $('edit-bill').textContent = editing.bill + (editing.owner ? ' • ' + editing.owner.name : '');
    $('edit-price').value = editing.price;
    $('edit-price').disabled = !!editing.workflow;
    $('edit-price-label').hidden = !!editing.workflow;
    $('edit-manual-wrap').hidden = !editing.workflow;
    $('edit-manual-price').value = editing.manual_price ?? '';
    $('edit-manual-price').disabled = !!editing.paid;
    $('edit-manual-note').value = editing.manual_note ?? '';
    $('edit-manual-note').disabled = !!editing.paid;
    $('edit-clear-manual').hidden = !(editing.workflow && editing.manual_price != null && !editing.paid);
    $('edit-brake').value = editing.brake;
    $('edit-message').textContent = '';
    $('edit-dialog').showModal();
  }
  if (del) {
    const row = state.entries.find(r => r.id === Number(del.dataset.delete));
    const ok = await confirmDialog({
      title: 'ลบรายการบิล',
      body: `ยืนยันลบบิล ${row ? row.bill : ''} ออกจากรายการ?\nคุณสามารถยิงบิลเพื่อลงรายการใหม่ หรือคืนรายการจากหน้าประวัติได้`,
      confirmText: 'ลบรายการ',
      danger: true,
    });
    if (ok) {
      try { await api('/api/delete', { id: Number(del.dataset.delete) }); await refresh(); toast('ลบรายการแล้ว', 'success'); }
      catch (err) { message(err.message, true); toast(err.message, 'error'); }
    }
  }
};

$('edit-clear-manual').onclick = async () => {
  if (!editing) return;
  try {
    await api('/api/update', { id: editing.id, brake: $('edit-brake').value, clear_manual_price: true });
    $('edit-dialog').close(); await refresh();
    message('กลับไปใช้ราคาอัตโนมัติแล้ว'); toast('กลับไปใช้ราคาอัตโนมัติแล้ว', 'success');
  } catch (err) { $('edit-message').textContent = err.message; }
};

$('edit-form').onsubmit = async e => {
  e.preventDefault();
  try {
    const payload = editing.workflow
      ? { id: editing.id, brake: $('edit-brake').value, manual_price: $('edit-manual-price').value || null, manual_note: $('edit-manual-note').value, clear_manual_price: !$('edit-manual-price').value && editing.manual_price != null }
      : { id: editing.id, price: $('edit-price').value, brake: $('edit-brake').value };
    await api('/api/update', payload);
    $('edit-dialog').close(); await refresh();
    message('บันทึกการแก้ไขแล้ว'); toast('บันทึกการแก้ไขแล้ว', 'success');
  } catch (err) { $('edit-message').textContent = err.message; }
};

$('recheck').onclick = async () => {
  $('recheck').disabled = true;
  try {
    const r = await api('/api/recheck', {});
    await refresh();
    const msg = `ตรวจข้อมูลแล้ว อัปเดต ${fmt(r.updated, 0)} รายการ`;
    message(msg); toast(msg, 'success');
  } catch (err) { message(err.message, true); toast(err.message, 'error'); }
  finally { $('recheck').disabled = false; }
};

$('export').onclick = () => {
  const a = document.createElement('a');
  a.href = '/api/report?' + new URLSearchParams({ station, search: $('bill-search').value });
  a.download = 'cane-report.xlsx';
  a.click();
};

document.addEventListener('keydown', e => {
  if (e.key === 'F2' && !viewOnly) { e.preventDefault(); $('barcode').focus(); $('barcode').select(); }
});

document.addEventListener('DOMContentLoaded', async () => {
  try {
    const access = await api('/api/token');
    token = access.token; viewOnly = access.view_only;
    document.body.classList.toggle('view-only', viewOnly);
    if (access.web_mode) {
      const statusText = document.querySelector('.side-status-text');
      const statusSub = $('side-status-sub');
      if (statusText) statusText.textContent = 'ระบบออนไลน์ • BillOiy';
      if (statusSub) statusSub.textContent = viewOnly ? 'สิทธิ์เปิดดูรายงาน' : 'เชื่อมต่อฐานข้อมูลบนเซิร์ฟเวอร์';
      const logoutBtn = $('logout-btn');
      if (logoutBtn) {
        logoutBtn.hidden = false;
        logoutBtn.onclick = async () => {
          try { await fetch('/api/logout', { method: 'POST' }); } catch {}
          location.href = '/login';
        };
      }
    }
    if (viewOnly) {
      const banner = document.createElement('div');
      banner.className = 'viewer-banner';
      banner.textContent = access.web_mode
        ? 'โหมดเปิดดูข้อมูล • สามารถดูและดาวน์โหลดรายงานได้ (ไม่สามารถแก้ไขหรือลบได้)'
        : 'โหมดเปิดดูข้อมูล • ข้อมูลจากเครื่องหลัก (ไม่สามารถแก้ไขหรือลบได้)';
      document.querySelector('header').after(banner);
    }
    await refresh();
    if ($('dashboard-view').hidden) $('barcode').focus();
  } catch (e) { message(e.message, true); }
});
