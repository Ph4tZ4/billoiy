let currentView = 'dashboard', dashboardVersion = 0, dashboardFilters = {};

function setView(view) {
  currentView = view;
  $('entries-view').hidden = view !== 'entries';
  $('dashboard-view').hidden = view !== 'dashboard';
  $('office-view').hidden = view !== 'office';
  $('operations-view').hidden = view !== 'operations';
  const navs = [
    ['dashboard-nav', view === 'dashboard'],
    ['office-nav', view === 'office'],
    ['all-stations', view === 'entries' && !station],
    ['operations-open', view === 'operations'],
  ];
  for (const [id, active] of navs) {
    $(id).classList.toggle('active', active);
    if (active) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  const title = { dashboard: 'Dashboard', office: 'ข้อมูลบิลโรงงาน', entries: 'รายการรับอ้อย', operations: 'จัดการข้อมูลและตั้งค่า' }[view];
  const mt = $('mobile-title');
  if (mt) mt.textContent = title;
  $('chart-tooltip').hidden = true;
}

$('dashboard-nav').onclick = () => { setView('dashboard'); loadDashboard(); };
const originalSelectStation = selectStation;
selectStation = async s => { setView('entries'); return originalSelectStation(s); };

const comboControls={};
const chosen = select => [...select.options].filter(o => o.value && o.selected).map(o => o.value);
// Several stations travel as one newline-separated value; the server splits them.
const stationFilter = id => chosen($(id)).join('\n');
function stationText(value) {
  const names = value ? value.split('\n') : [];
  return names.length > 1 ? `เลือก ${names.length} สถานี` : names[0] || 'ทุกสถานี';
}
function enhanceSelect(id, { searchable = !['dash-status', 'dash-grade', 'bulk-grade', 'trend-range', 'sort', 'office-state', 'office-grade', 'office-issue', 'office-trend-range'].includes(id) } = {}) {
  const select = $(id);
  if (comboControls[id]) return;
  select.hidden = true;
  const multiple = select.multiple;
  const root = document.createElement('div'); root.className = 'custom-select';
  const input = document.createElement(searchable ? 'input' : 'button');
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-haspopup', 'listbox');
  input.setAttribute('aria-label', select.getAttribute('aria-label') || select.parentElement.firstChild?.textContent.trim() || id);
  if (searchable) { input.type = 'text'; input.autocomplete = 'off'; }
  else { input.type = 'button'; input.className = 'select-trigger'; }
  const arrow = document.createElement(searchable ? 'button' : 'span');
  arrow.className = 'select-arrow'; arrow.textContent = '⌄';
  if (searchable) { arrow.type = 'button'; arrow.tabIndex = -1; arrow.setAttribute('aria-label', 'เปิดรายการตัวเลือก'); }
  else arrow.setAttribute('aria-hidden', 'true');
  const menu = document.createElement('div'); menu.className = 'select-menu'; menu.id = id + '-options';
  menu.setAttribute('role', 'listbox'); menu.hidden = true;
  if (multiple) { menu.classList.add('multiple'); menu.setAttribute('aria-multiselectable', 'true'); }
  input.setAttribute('aria-controls', menu.id);
  root.append(input, arrow); select.after(root);
  (select.closest('dialog') || document.body).appendChild(menu);
  const c = { select, root, input, menu, searchable, focusIdx: -1 };
  comboControls[id] = c;
  let moved = false, startPoint;

  const close = () => { menu.hidden = true; c.focusIdx = -1; input.setAttribute('aria-expanded', 'false'); syncCombo(id); };
  c.close = close;

  const position = () => {
    if (menu.hidden) return;
    const r = root.getBoundingClientRect(), vv = window.visualViewport;
    const top = vv?.offsetTop || 0, height = vv?.height || innerHeight, width = vv?.width || innerWidth, bottom = top + height;
    if (r.bottom < top || r.top > bottom) { close(); return; }
    const below = bottom - r.bottom - 14, above = r.top - top - 14, useAbove = below < 160 && above > below;
    menu.style.width = Math.min(Math.max(r.width, 180), width - 16) + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, width - menu.offsetWidth - 8)) + 'px';
    menu.style.maxHeight = Math.max(80, Math.min(320, useAbove ? above : below)) + 'px';
    menu.style.top = (useAbove ? Math.max(top + 8, r.top - menu.offsetHeight - 6) : r.bottom + 6) + 'px';
  };

  const render = () => {
    const q = searchable ? input.value.trim().toLowerCase() : '';
    const items = [...select.options].filter(o => !q || o.text.toLowerCase().includes(q));
    if (c.focusIdx >= items.length) c.focusIdx = items.length - 1;
    const isOn = o => !multiple ? o.value === select.value : o.value ? o.selected : !chosen(select).length;
    menu.innerHTML = items.map((o, idx) =>
      `<button type="button" role="option" aria-selected="${isOn(o)}" data-value="${esc(o.value)}" class="${isOn(o) ? 'selected' : ''}${idx === c.focusIdx ? ' focused' : ''}">${esc(o.text)}</button>`
    ).join('') || '<span class="no-option">ไม่พบตัวเลือก</span>';
  };

  const commit = value => {
    if (multiple) {
      for (const o of select.options) {
        if (!value) o.selected = false;
        else if (o.value === value) o.selected = !o.selected;
      }
      render();
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    select.value = value;
    close();
    select.dispatchEvent(new Event('change', { bubbles: true }));
    if (!searchable) input.focus({ preventScroll: true });
  };

  const open = () => {
    Object.values(comboControls).forEach(other => { if (other !== c) other.close(); });
    if (menu.hidden && searchable) input.value = '';
    c.focusIdx = -1;
    render();
    menu.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    position();
  };

  if (searchable) {
    input.onfocus = open;
    input.onclick = open;
    input.oninput = () => { c.focusIdx = 0; render(); menu.hidden = false; input.setAttribute('aria-expanded', 'true'); position(); };
    arrow.onclick = () => { if (menu.hidden) { input.focus(); open(); } else close(); };
  } else {
    input.onclick = () => menu.hidden ? open() : close();
  }

  menu.addEventListener('pointerdown', e => { moved = false; startPoint = { x: e.clientX, y: e.clientY }; });
  menu.addEventListener('pointermove', e => { if (startPoint && Math.hypot(e.clientX - startPoint.x, e.clientY - startPoint.y) > 8) moved = true; });
  // Keep focus in the search box so ticking several boxes does not drop keyboard users out of the menu.
  if (multiple) menu.addEventListener('mousedown', e => { if (e.target.closest('[data-value]')) e.preventDefault(); });
  menu.onclick = e => { if (moved) return; const option = e.target.closest('[data-value]'); if (option) commit(option.dataset.value); };

  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') { close(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (menu.hidden) open();
      const choices = [...(menu.querySelectorAll ? menu.querySelectorAll('[data-value]') : [])];
      if (!choices.length) return;
      if (c.focusIdx < 0) c.focusIdx = Math.max(0, choices.findIndex(b => b.getAttribute('aria-selected') === 'true'));
      else c.focusIdx = Math.max(0, Math.min(choices.length - 1, c.focusIdx + (e.key === 'ArrowDown' ? 1 : -1)));
      render();
      menu.querySelector?.('.focused')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && !menu.hidden) {
      e.preventDefault();
      const target = menu.querySelector?.('.focused') || (!multiple && menu.querySelector?.('[data-value]'));
      if (target) commit(target.dataset.value); else close();
    }
  });

  document.addEventListener('pointerdown', e => { if (!root.contains(e.target) && !menu.contains(e.target)) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
  window.addEventListener('resize', position);
  window.addEventListener('scroll', e => { if (e.target !== menu) position(); }, { capture: true, passive: true });
  window.visualViewport?.addEventListener('resize', position);
  window.visualViewport?.addEventListener('scroll', position);
  syncCombo(id);
}

function syncCombo(id) {
  const c = comboControls[id];
  // An open checkbox menu keeps the user's search text while results reload.
  if (!c || (c.select.multiple && !c.menu.hidden)) return;
  const text = c.select.multiple ? stationText(stationFilter(id)) : c.select.options[c.select.selectedIndex]?.text || '';
  if (c.searchable) c.input.value = text;
  else c.input.textContent = text;
}

function options(id, values, label) {
  const select = $(id), selected = chosen(select);
  select.innerHTML = `<option value="">${label}</option>` + values.map(v => `<option value="${esc(v)}">${esc(id.endsWith('grade') ? gradeLabel(v) : v)}</option>`).join('');
  for (const o of select.options) if (selected.includes(o.value)) o.selected = true;
  syncCombo(id);
}

const calendarControls={};
let calendarListenersBound = false;
function isoToDisplay(iso) { if (!iso) return ''; const [y, m, d] = iso.split('-'); return `${d}/${m}/${y}`; }
function displayToIso(value) {
  value = value.trim();
  if (!value) return '';
  let match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) return value;
  match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  const year = Number(match[3]) >= 2400 ? Number(match[3]) - 543 : Number(match[3]);
  const month = Number(match[2]), day = Number(match[1]), parsed = new Date(year, month - 1, day);
  return parsed.getFullYear() === year && parsed.getMonth() === month - 1 && parsed.getDate() === day
    ? `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : null;
}

function bindCalendarGlobals() {
  if (calendarListenersBound) return;
  calendarListenersBound = true;
  document.addEventListener('pointerdown', e => {
    for (const ctrl of Object.values(calendarControls)) {
      if (!ctrl.wrap.contains(e.target)) ctrl.panel.hidden = true;
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    for (const ctrl of Object.values(calendarControls)) {
      if (!ctrl.panel.hidden) { ctrl.panel.hidden = true; ctrl.button.focus(); }
    }
  });
}

function enhanceDate(id) {
  bindCalendarGlobals();
  const input = $(id);
  if (!input) return;
  const wrap = document.createElement('div'); wrap.className = 'custom-date';
  input.parentNode.insertBefore(wrap, input); wrap.appendChild(input); input.hidden = true;
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'date-picker-button';
  button.innerHTML = '<span>เลือกวันที่</span><svg class="ico" aria-hidden="true"><use href="#i-calendar"/></svg>';
  button.setAttribute('aria-label', 'เปิดปฏิทินเลือกวันที่');
  const panel = document.createElement('div'); panel.className = 'calendar-panel'; panel.hidden = true;
  wrap.append(button, panel);
  let cursor = new Date();
  const sync = () => {
    button.querySelector('span').textContent = input.value || 'เลือกวันที่';
    button.classList.toggle('has-value', !!input.value);
  };
  const setIso = iso => {
    input.value = iso ? isoToDisplay(iso) : '';
    sync();
    panel.hidden = true;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    button.focus();
  };
  const ctrl = { input, panel, wrap, button, getIso: () => displayToIso(input.value), sync };
  calendarControls[id] = ctrl;

  const monthsTh = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  const todayIso = () => {
    const n = new Date();
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  };
  const shiftIso = days => {
    const n = new Date(); n.setDate(n.getDate() + days);
    return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  };

  const render = () => {
    const y = cursor.getFullYear(), m = cursor.getMonth();
    const first = (new Date(y, m, 1).getDay() + 6) % 7, last = new Date(y, m + 1, 0).getDate();
    const today = todayIso(), current = displayToIso(input.value);
    const years = Array.from({ length: 11 }, (_, i) => new Date().getFullYear() - 5 + i);
    if (!years.includes(y)) years.push(y);
    years.sort((a, b) => a - b);

    let days = '<div class="calendar-week">' + ['จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส', 'อา'].map(x => `<span>${x}</span>`).join('') + '</div><div class="calendar-days">';
    for (let n = 0; n < first; n++) days += '<span></span>';
    for (let d = 1; d <= last; d++) {
      const iso = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const cls = [current === iso ? 'selected' : '', today === iso ? 'today' : ''].filter(Boolean).join(' ');
      days += `<button type="button" data-date="${iso}" class="${cls}">${d}</button>`;
    }
    panel.innerHTML =
      `<div class="calendar-presets"><button type="button" data-preset="0">วันนี้</button><button type="button" data-preset="-6">7 วันก่อน</button><button type="button" data-preset="-29">30 วันก่อน</button></div>` +
      `<div class="calendar-head"><button type="button" data-month="-1" aria-label="เดือนก่อนหน้า">‹</button>` +
      `<div class="calendar-selects"><select class="cal-month" aria-label="เลือกเดือน">${monthsTh.map((t, i) => `<option value="${i}" ${i === m ? 'selected' : ''}>${t}</option>`).join('')}</select>` +
      `<select class="cal-year" aria-label="เลือกปี">${years.map(yr => `<option value="${yr}" ${yr === y ? 'selected' : ''}>${yr + 543}</option>`).join('')}</select></div>` +
      `<button type="button" data-month="1" aria-label="เดือนถัดไป">›</button></div>` +
      `${days}</div><button type="button" class="calendar-clear">ล้างวันที่</button>`;
  };

  const open = () => {
    for (const other of Object.values(calendarControls)) { if (other !== ctrl) other.panel.hidden = true; }
    const iso = displayToIso(input.value);
    if (iso) cursor = new Date(iso + 'T00:00:00');
    render();
    panel.hidden = false;
  };

  button.onclick = () => panel.hidden ? open() : (panel.hidden = true);
  panel.onchange = e => {
    if (e.target.classList.contains('cal-month')) { cursor = new Date(cursor.getFullYear(), Number(e.target.value), 1); render(); }
    if (e.target.classList.contains('cal-year')) { cursor = new Date(Number(e.target.value), cursor.getMonth(), 1); render(); }
  };
  panel.onclick = e => {
    const preset = e.target.closest('[data-preset]');
    if (preset) { setIso(shiftIso(Number(preset.dataset.preset))); return; }
    const month = e.target.closest('[data-month]');
    if (month) { cursor = new Date(cursor.getFullYear(), cursor.getMonth() + Number(month.dataset.month), 1); render(); return; }
    const day = e.target.closest('[data-date]');
    if (day) { setIso(day.dataset.date); return; }
    if (e.target.closest('.calendar-clear')) setIso('');
  };
  sync();
}

function dashParams() {
  const start = calendarControls['dash-start'].getIso(), end = calendarControls['dash-end'].getIso();
  if (start === null || end === null) throw Error('กรุณากรอกวันที่เป็นรูปแบบ วว/ดด/ปปปป');
  return new URLSearchParams({ station: stationFilter('dash-station'), start, end, status: $('dash-status').value, grade: $('dash-grade').value });
}

function dateLabel(value) {
  const [y, m, d] = value.split('-').map(Number);
  return new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'short', year: '2-digit' }).format(new Date(y, m - 1, d));
}
function gradeLabel(value) { return String(value).replace(/\.0+$/, ''); }
function profitCell(value) {
  return value === null || value === undefined
    ? '<span class="muted">รอตรวจ / ตั้งราคา</span>'
    : `<span class="${value < 0 ? 'profit-negative' : 'profit-positive'}">${value < 0 ? 'ขาดทุน' : 'กำไร'} ${fmt(Math.abs(value))}</span>`;
}

function bars(items, label, value, unit) {
  if (!items.length) return '<div class="chart-empty">ไม่มีข้อมูลที่ตรงกับตัวกรอง</div>';
  const max = Math.max(...items.map(i => Number(i[value])), 0);
  return items.map(i =>
    `<div class="bar-item"><div><span title="${esc(i[label])}">${esc(i[label])}</span><strong>${fmt(i[value])} ${unit}</strong></div>` +
    `<div class="bar-track"><span style="width:${max ? Math.max(0, Number(i[value]) / max * 100) : 0}%"></span></div></div>`
  ).join('');
}

const GRADE_COLORS = ['#266033', '#4f915b', '#87bf8c', '#c99b2e', '#d97736', '#7c8b80'];
function renderGrades(grades) {
  if (!grades.length) return '<div class="chart-empty">ไม่มีข้อมูลเกรดอ้อยในมุมมองนี้</div>';
  const total = grades.reduce((s, g) => s + Number(g.weight || 0), 0);
  const stack = `<div class="grade-stack" aria-hidden="true">${grades.map((g, i) => {
    const pct = total ? Number(g.weight || 0) / total * 100 : 0;
    return `<span style="width:${pct}%;background:${GRADE_COLORS[i % GRADE_COLORS.length]}"></span>`;
  }).join('')}</div>`;
  const rows = grades.map((g, i) => {
    const pct = total ? Number(g.weight || 0) / total * 100 : 0;
    return `<div class="grade-row"><span class="grade-name"><span class="grade-dot" style="background:${GRADE_COLORS[i % GRADE_COLORS.length]}"></span>เกรด ${esc(gradeLabel(g.grade))}</span>` +
      `<span class="grade-val"><strong>${fmt(g.weight)} ตัน</strong><span>${fmt(pct, 1)}%</span></span></div>`;
  }).join('');
  return stack + rows;
}

function renderDashboardKpis(t) {
  const profitTotal = Math.max(0, Number(t.profit_positive || 0)) + Math.max(0, Number(t.loss || 0));
  const profitPct = profitTotal ? Math.max(0, Number(t.profit_positive || 0)) / profitTotal * 100 : 0;
  const lossPct = profitTotal ? 100 - profitPct : 0;
  const payTotal = Math.max(0, Number(t.paid_money || 0)) + Math.max(0, Number(t.unpaid_money || 0));
  const paidPct = payTotal ? Math.max(0, Number(t.paid_money || 0)) / payTotal * 100 : 0;
  const unpaidPct = payTotal ? 100 - paidPct : 0;

  return `<div class="kpi-hero-grid">
    <article class="kpi-card">
      <div class="stat-label"><span>น้ำหนักอ้อยสุทธิ</span><svg class="ico" aria-hidden="true"><use href="#i-scale"/></svg></div>
      <strong>${fmt(t.weight)} <em>ตัน</em></strong>
      <small>เฉลี่ย ${fmt(t.avg_weight)} ตัน / บิล</small>
    </article>
    <article class="kpi-card accent">
      <div class="stat-label"><span>ยอดเงินจ่ายรวม</span><svg class="ico" aria-hidden="true"><use href="#i-wallet"/></svg></div>
      <strong>${fmt(t.money)} <em>บาท</em></strong>
      <small>ราคาเฉลี่ย ${fmt(t.avg_price)} บาท/ตัน</small>
    </article>
    <article class="kpi-card accent ${t.profit < 0 ? 'loss-card' : ''}">
      <div class="stat-label"><span>กำไร / ขาดทุนสุทธิ</span><svg class="ico" aria-hidden="true"><use href="#i-receipt"/></svg></div>
      <strong>${t.profit < 0 ? '−' : ''}${fmt(Math.abs(t.profit))} <em>บาท</em></strong>
      <small>เฉพาะบิล OK ที่ตั้งราคาแล้ว</small>
    </article>
    <article class="kpi-card">
      <div class="stat-label"><span>จำนวนบิล / สถานะ OK</span><svg class="ico" aria-hidden="true"><use href="#i-check"/></svg></div>
      <strong>${fmt(t.count, 0)} <em>บิล</em></strong>
      <small>OK ${t.count ? fmt(t.ok_rate, 1) + '%' : '—'} (${fmt(t.ok, 0)} บิล) • CCS ${fmt(t.avg_ccs)}</small>
    </article>
  </div>
  <div class="kpi-breakdown-grid">
    <article class="summary-card">
      <div class="summary-card-head"><h3>โครงสร้างกำไร / ขาดทุนและคุณภาพ</h3><span>ราคาเฉลี่ย ${fmt(t.avg_price)} บ./ตัน</span></div>
      <div class="stacked-bar" aria-hidden="true"><span class="stacked-seg seg-ok" style="width:${profitPct}%"></span><span class="stacked-seg seg-loss" style="width:${lossPct}%"></span></div>
      <div class="metric-grid">
        <div class="metric-item"><span>กำไรรวม (บิลกำไร)</span><strong class="pos">${fmt(t.profit_positive)} บ.</strong></div>
        <div class="metric-item"><span>ขาดทุนรวม (บิลขาดทุน)</span><strong class="neg">${fmt(t.loss)} บ.</strong></div>
        <div class="metric-item"><span>CCS เฉลี่ยถ่วงน้ำหนัก</span><strong>${fmt(t.avg_ccs)} CCS</strong></div>
        <div class="metric-item"><span>รอตั้งราคา</span><strong>${fmt(t.unpriced, 0)} บิล (${fmt(t.pending_weight)} ตัน)</strong></div>
      </div>
    </article>
    <article class="summary-card">
      <div class="summary-card-head"><h3>สถานะการจ่ายเงินและส่วนต่าง</h3><span>จ่ายแล้ว ${payTotal ? fmt(paidPct, 1) + '%' : '—'}</span></div>
      <div class="stacked-bar" aria-hidden="true"><span class="stacked-seg seg-paid" style="width:${paidPct}%"></span><span class="stacked-seg seg-unpaid" style="width:${unpaidPct}%"></span></div>
      <div class="metric-grid">
        <div class="metric-item"><span>ยอดจ่ายจริง</span><strong class="pos">${fmt(t.paid_money)} บ.</strong></div>
        <div class="metric-item"><span>ยอดค้างจ่าย</span><strong>${fmt(t.unpaid_money)} บ.</strong></div>
        <div class="metric-item"><span>คำนวณล่าสุด (บิลจ่ายแล้ว)</span><strong>${fmt(t.paid_latest)} บ.</strong></div>
        <div class="metric-item"><span>ส่วนต่างหลังจ่าย</span><strong class="${t.payment_difference ? 'neg' : ''}">${fmt(t.payment_difference)} บ.</strong></div>
      </div>
    </article>
  </div>`;
}

function renderDashboardSkeleton() {
  $('dash-kpis').innerHTML = `<div class="kpi-hero-grid">${'<div class="skeleton skeleton-card"></div>'.repeat(4)}</div>` +
    `<div class="kpi-breakdown-grid">${'<div class="skeleton skeleton-card"></div>'.repeat(2)}</div>`;
}

async function loadDashboard() {
  let params;
  try { params = dashParams(); } catch (error) { $('dash-context').textContent = error.message; return; }
  const version = ++dashboardVersion, filters = Object.fromEntries(params);
  dashboardFilters = filters;
  $('dash-context').textContent = 'กำลังสรุปข้อมูล…';
  $('dashboard-view').setAttribute('aria-busy', 'true');
  $('dash-refresh').disabled = true;
  if (!$('dash-kpis').children.length) renderDashboardSkeleton();

  try {
    const data = await api('/api/dashboard?' + params);
    if (version !== dashboardVersion) return;
    options('dash-station', data.available_stations, 'ทุกสถานี');
    options('dash-grade', data.available_grades, 'ทุกเกรด');
    const t = data.totals;
    $('dash-context').textContent = `สรุปจาก ${fmt(t.count, 0)} / ${fmt(data.bounds.total, 0)} บิล • ${stationText(filters.station)} • ${filters.start ? dateLabel(filters.start) : 'ตั้งแต่เริ่มต้น'} ถึง ${filters.end ? dateLabel(filters.end) : 'ล่าสุด'} • ${filters.status || 'ทุกสถานะ'} • ${filters.grade ? 'เกรด ' + filters.grade : 'ทุกเกรด'}`;
    $('dash-kpis').innerHTML = renderDashboardKpis(t);
    updateTrend(data.daily, filters);
    $('dash-ranking').innerHTML = bars(data.stations.slice(0, 10), 'station', 'weight', 'ตัน');
    $('dash-quality').innerHTML =
      `<button type="button" class="quality-row clickable" data-issue="not_found"><span>บิลไม่พบข้อมูล <small>กดเพื่อดูรายการ</small></span><strong class="${t.not_found ? 'danger-num' : ''}">${fmt(t.not_found, 0)} บิล ›</strong></button>` +
      `<button type="button" class="quality-row clickable" data-issue="unpriced"><span>บิลรอตรวจราคา <small>กดเพื่อดูรายการ</small></span><strong class="${t.unpriced ? 'attention' : ''}">${fmt(t.unpriced, 0)} บิล ›</strong></button>` +
      `<button type="button" class="quality-row clickable" data-issue="pending"><span>บิลรอตรวจ <small>กดเพื่อดูรายการ</small></span><strong class="${t.pending ? 'attention' : ''}">${fmt(t.pending, 0)} บิล ›</strong></button>` +
      `<button type="button" class="quality-row clickable" data-issue="payment_review"><span>บิลรอยืนยันยอดเดิม <small>กดเพื่อดูรายการ</small></span><strong class="${t.payment_review ? 'attention' : ''}">${fmt(t.payment_review, 0)} บิล ›</strong></button>` +
      `<div class="quality-row"><span>วันที่บิลอ่านไม่ได้ / ไม่ระบุ</span><strong>${fmt(t.undated, 0)} บิล</strong></div>` +
      `<div class="quality-row"><span>ค่าน้ำมันรวม</span><strong>${fmt(t.oil)} บาท</strong></div>` +
      `<div class="quality-row"><span>ปริมาณน้ำมันรวม</span><strong>${fmt(t.liters)} ลิตร</strong></div>`;
    $('dash-grades').innerHTML = renderGrades(data.grades);
    $('dash-station-rows').innerHTML = data.stations.map(s =>
      `<tr><td><button type="button" class="station-link" data-dash-station="${esc(s.station)}">${esc(s.station)}</button></td>` +
      `<td class="num">${fmt(s.count, 0)}</td><td class="num">${fmt(s.weight)}</td><td class="num">${fmt(s.avg_ccs)}</td>` +
      `<td class="num">${fmt(s.oil)}</td><td class="num amount">${fmt(s.money)}</td><td class="num">${profitCell(s.profit)}</td>` +
      `<td class="num">${fmt(s.ok * 100 / s.count, 1)}%</td></tr>`
    ).join('') || '<tr><td colspan="8" class="chart-empty">ไม่มีข้อมูลที่ตรงกับตัวกรอง</td></tr>';
  } catch (error) {
    if (version === dashboardVersion) {
      $('dash-context').innerHTML = `<div class="error-banner" style="width:100%;margin:0"><span>โหลด Dashboard ไม่สำเร็จ: ${esc(error.message)}</span><button type="button" class="button secondary" id="dash-retry">ลองใหม่</button></div>`;
      $('dash-retry').onclick = loadDashboard;
    }
  } finally {
    if (version === dashboardVersion) {
      $('dashboard-view').setAttribute('aria-busy', 'false');
      $('dash-refresh').disabled = false;
    }
  }
}

let filterTimer;
function scheduleDashboard() { clearTimeout(filterTimer); filterTimer = setTimeout(loadDashboard, 250); }
for (const id of ['dash-station', 'dash-status', 'dash-grade']) $(id).addEventListener('change', scheduleDashboard);
for (const id of ['dash-start', 'dash-end']) $(id).addEventListener('input', scheduleDashboard);
$('dash-filters').onsubmit = e => e.preventDefault();
$('dash-refresh').onclick = loadDashboard;
$('dash-reset').onclick = () => {
  $('dash-filters').reset();
  for (const id of ['dash-station', 'dash-status', 'dash-grade']) syncCombo(id);
  for (const id of ['dash-start', 'dash-end']) calendarControls[id].sync();
  loadDashboard();
};

$('dash-station-rows').onclick = e => {
  const button = e.target.closest('[data-dash-station]');
  if (button) { $('bill-search').value = ''; selectStation(button.dataset.dashStation).catch(error => message(error.message, true)); }
};

$('dash-quality').onclick = async e => {
  const button = e.target.closest('[data-issue]');
  if (!button) return;
  const issue = button.dataset.issue;
  const title = { not_found: 'บิลไม่พบข้อมูล', unpriced: 'บิลรอตรวจราคา', pending: 'บิลรอตรวจ', payment_review: 'บิลรอยืนยันยอดเดิม' }[issue];
  $('issues-title').textContent = title;
  $('issues-caption').textContent = 'กำลังโหลด…';
  $('issues-rows').innerHTML = '<tr><td colspan="7"><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line"></div></td></tr>';
  $('issues-dialog').showModal();
  try {
    const result = await api('/api/dashboard/issues?' + new URLSearchParams({ ...dashboardFilters, issue }));
    $('issues-caption').textContent = `แสดง ${fmt(result.items.length, 0)} รายการล่าสุด (สูงสุด 300 รายการ)`;
    $('issues-rows').innerHTML = result.items.map(r =>
      `<tr><td><button type="button" class="station-link" data-detail="${r.id}">${esc(r.bill)}</button></td>` +
      `<td>${esc(r.station)}</td><td>${esc(r.data[2])}</td><td class="num">${fmt(r.data[4])}</td>` +
      `<td class="num">${fmt(r.price)}</td><td class="num">${profitCell(r.profit)}</td>` +
      `<td>${statusBadge(r.payment_review ? 'รอยืนยันยอดเดิม' : r.status)}${r.hold_reason ? `<small>${esc(r.hold_reason)}</small>` : ''}</td></tr>`
    ).join('') || '<tr><td colspan="7" class="chart-empty">ไม่พบรายการ</td></tr>';
  } catch (error) { $('issues-caption').textContent = error.message; }
};

const OFFICE_STATES = { waiting: 'ยังไม่มาเบิก', received: 'มาเบิกแล้ว', paid: 'จ่ายแล้ว' };
const OFFICE_FILTERS = ['office-station', 'office-state', 'office-grade', 'office-issue'];
let officePage = 1, officeVersion = 0, officeTimer;
const pct = (part, whole) => whole ? part * 100 / whole : 0;

function renderOfficeKpis(t) {
  const came = t.received + t.paid, cameWeight = t.received_weight + t.paid_weight;
  const share = [['seg-unpaid', t.waiting], ['seg-received', t.received], ['seg-paid', t.paid]]
    .map(([cls, n]) => `<span class="stacked-seg ${cls}" style="width:${pct(n, t.count)}%"></span>`).join('');
  return `<div class="kpi-hero-grid">
    <article class="kpi-card">
      <div class="stat-label"><span>บิลจากโรงงาน</span><svg class="ico" aria-hidden="true"><use href="#i-receipt"/></svg></div>
      <strong>${fmt(t.count, 0)} <em>บิล</em></strong>
      <small>${fmt(t.stations, 0)} สถานี • ${t.first_date ? dateLabel(t.first_date) + ' – ' + dateLabel(t.last_date) : 'ยังไม่มีวันที่'}</small>
    </article>
    <article class="kpi-card accent">
      <div class="stat-label"><span>น้ำหนักอ้อยสุทธิ</span><svg class="ico" aria-hidden="true"><use href="#i-scale"/></svg></div>
      <strong>${fmt(t.weight)} <em>ตัน</em></strong>
      <small>เฉลี่ย ${fmt(t.avg_weight)} ตัน / บิล</small>
    </article>
    <article class="kpi-card">
      <div class="stat-label"><span>CCS เฉลี่ย</span><svg class="ico" aria-hidden="true"><use href="#i-check"/></svg></div>
      <strong>${fmt(t.avg_ccs)} <em>CCS</em></strong>
      <small>ถ่วงตามน้ำหนัก • ยังไม่มี CCS ${fmt(t.no_ccs, 0)} บิล</small>
    </article>
    <article class="kpi-card ${t.waiting ? 'loss-card' : ''}">
      <div class="stat-label"><span>ยังไม่มาเบิก</span><svg class="ico" aria-hidden="true"><use href="#i-alert"/></svg></div>
      <strong>${fmt(t.waiting, 0)} <em>บิล</em></strong>
      <small>${fmt(t.waiting_weight)} ตัน • ค้างเกิน 3 วัน ${fmt(t.overdue, 0)} บิล</small>
    </article>
  </div>
  <div class="kpi-breakdown-grid">
    <article class="summary-card">
      <div class="summary-card-head"><h3>ความคืบหน้าการมาเบิกเงิน</h3><span>มาเบิกแล้ว ${t.count ? fmt(pct(came, t.count), 1) + '%' : '—'}</span></div>
      <div class="stacked-bar" aria-hidden="true">${share}</div>
      <div class="metric-grid">
        <div class="metric-item"><span><span class="grade-dot" style="background:#e09f24"></span>ยังไม่มาเบิก</span><strong>${fmt(t.waiting, 0)} บิล • ${fmt(t.waiting_weight)} ตัน</strong></div>
        <div class="metric-item"><span><span class="grade-dot" style="background:#3f7fbf"></span>มาเบิกแล้ว (ยังไม่จ่าย)</span><strong>${fmt(t.received, 0)} บิล • ${fmt(t.received_weight)} ตัน</strong></div>
        <div class="metric-item"><span><span class="grade-dot" style="background:#266033"></span>จ่ายแล้ว</span><strong class="pos">${fmt(t.paid, 0)} บิล • ${fmt(t.paid_weight)} ตัน</strong></div>
        <div class="metric-item"><span>รวมมาเบิกแล้ว</span><strong>${fmt(came, 0)} บิล • ${fmt(cameWeight)} ตัน</strong></div>
      </div>
    </article>
    <article class="summary-card">
      <div class="summary-card-head"><h3>ค่าน้ำมันตามบิลโรงงาน</h3><span>${fmt(t.oil_bills, 0)} บิลมีน้ำมัน</span></div>
      <div class="stacked-bar" aria-hidden="true"><span class="stacked-seg seg-pending" style="width:${pct(t.oil_bills, t.count)}%"></span></div>
      <div class="metric-grid">
        <div class="metric-item"><span>ค่าน้ำมันรวม</span><strong>${fmt(t.oil)} บ.</strong></div>
        <div class="metric-item"><span>ปริมาณน้ำมันรวม</span><strong>${fmt(t.liters)} ลิตร</strong></div>
        <div class="metric-item"><span>ราคาเฉลี่ย</span><strong>${t.liters ? fmt(t.oil / t.liters) : '—'} บ./ลิตร</strong></div>
        <div class="metric-item"><span>น้ำมันต่อตันอ้อย</span><strong>${t.weight ? fmt(t.oil / t.weight) : '—'} บ./ตัน</strong></div>
      </div>
    </article>
  </div>`;
}

function officeQuality(t) {
  const row = (issue, label, value, tone) =>
    `<button type="button" class="quality-row clickable" data-office-issue="${issue}"><span>${label} <small>กดเพื่อดูรายการ</small></span>` +
    `<strong class="${value ? tone : ''}">${fmt(value, 0)} บิล ›</strong></button>`;
  return row('overdue', 'ค้างเบิกเกิน 3 วัน', t.overdue, 'danger-num') +
    row('no_ccs', 'ยังไม่มีค่า CCS', t.no_ccs, 'attention') +
    row('no_plate', 'ไม่มีทะเบียนรถ', t.no_plate, 'attention') +
    row('undated', 'วันที่บิลอ่านไม่ได้', t.undated, 'attention') +
    row('oil_bills', 'บิลที่มีค่าน้ำมัน', t.oil_bills, '');
}

async function loadOffice() {
  const version = ++officeVersion;
  $('office-view').setAttribute('aria-busy', 'true');
  try {
    const start = calendarControls['office-start'].getIso(), end = calendarControls['office-end'].getIso();
    if (start === null || end === null) throw Error('กรุณากรอกวันที่เป็นรูปแบบ วว/ดด/ปปปป');
    const filters = { station: stationFilter('office-station'), start, end, state: $('office-state').value,
      grade: $('office-grade').value, issue: $('office-issue').value, search: $('office-search').value.trim() };
    const data = await api('/api/office-bills?' + new URLSearchParams({ ...filters, page: officePage }));
    if (version !== officeVersion) return;
    options('office-station', data.available_stations, 'ทุกสถานี');
    options('office-grade', data.available_grades, 'ทุกเกรด');
    const t = data.totals;
    const active = [filters.station && stationText(filters.station), filters.start && 'ตั้งแต่ ' + dateLabel(filters.start), filters.end && 'ถึง ' + dateLabel(filters.end),
      filters.state && OFFICE_STATES[filters.state], filters.grade && 'เกรด ' + filters.grade,
      filters.issue && $('office-issue').selectedOptions[0].text, filters.search && `ค้นหา "${filters.search}"`].filter(Boolean);
    $('office-context').textContent = `แสดง ${fmt(t.count, 0)} จาก ${fmt(data.bounds.total, 0)} บิล • ${active.join(' • ') || 'ไม่มีตัวกรอง'}` +
      (data.office ? ` • ข้อมูลอัปเดตล่าสุด ${stamp(data.office.sent_at)}` : '');
    $('office-kpis').innerHTML = renderOfficeKpis(t);
    window.updateOfficeTrend(data.daily);
    $('office-ranking').innerHTML = bars(data.stations.slice(0, 10), 'station', 'weight', 'ตัน');
    $('office-quality').innerHTML = officeQuality(t);
    $('office-grades').innerHTML = renderGrades(data.grades);
    $('office-station-rows').innerHTML = data.stations.map(s =>
      `<tr><td><button type="button" class="station-link" data-office-station="${esc(s.station)}">${esc(s.station)}</button></td>` +
      `<td class="num">${fmt(s.count, 0)}</td><td class="num">${fmt(s.weight)}</td><td class="num">${fmt(s.avg_ccs)}</td>` +
      `<td class="num">${fmt(s.oil)}</td><td class="num">${fmt(s.waiting, 0)}</td><td class="num">${fmt(s.received, 0)}</td>` +
      `<td class="num">${fmt(s.paid, 0)}</td><td class="num">${fmt(pct(s.received + s.paid, s.count), 1)}%</td></tr>`
    ).join('') || '<tr><td colspan="9" class="chart-empty">ไม่มีข้อมูลที่ตรงกับตัวกรอง</td></tr>';
    $('office-rows').innerHTML = data.rows.map(r => {
      const d = r.data, quota = typeof d[0] === 'number' ? String(Math.trunc(d[0])) : d[0];
      return `<tr><td><strong>${esc(r.bill)}</strong><small>${esc(quota ?? '')}</small></td>` +
        `<td>${r.bill_date ? dateLabel(r.bill_date) : esc(d[2] ?? '—')}<small>${esc(r.station)}</small></td>` +
        `<td>${esc(d[6] ?? '')}</td><td class="num">${fmt(d[4], 3)}</td>` +
        `<td class="num">${d[5] == null ? '—' : fmt(d[5])}<small>เกรด ${esc(gradeLabel(d[3] ?? ''))}</small></td>` +
        `<td class="num">${fmt(d[7])}<small>${fmt(d[8])} ลิตร</small></td>` +
        `<td><span class="status ${r.state === 'waiting' ? 'warning' : r.state === 'received' ? 'info' : ''}">${OFFICE_STATES[r.state]}</span></td></tr>`;
    }).join('') || '<tr><td colspan="7" class="chart-empty">ไม่พบบิล</td></tr>';
    const pages = Math.max(1, Math.ceil(t.count / 100));
    $('office-page-text').textContent = `${fmt(t.count, 0)} บิล`;
    $('office-page-label').textContent = `หน้า ${officePage} / ${pages}`;
    $('office-prev').disabled = officePage <= 1;
    $('office-next').disabled = officePage >= pages;
  } catch (error) {
    if (version === officeVersion) {
      $('office-context').innerHTML = `<div class="error-banner" style="width:100%;margin:0"><span>โหลดข้อมูลบิลโรงงานไม่สำเร็จ: ${esc(error.message)}</span><button type="button" class="button secondary" id="office-retry">ลองใหม่</button></div>`;
      $('office-retry').onclick = loadOffice;
    }
  } finally {
    if (version === officeVersion) $('office-view').setAttribute('aria-busy', 'false');
  }
}
function scheduleOffice() { officePage = 1; clearTimeout(officeTimer); officeTimer = setTimeout(loadOffice, 250); }
function setOfficeFilter(id, value) { $(id).value = value; syncCombo(id); scheduleOffice(); }
$('office-nav').onclick = () => { setView('office'); loadOffice(); };
$('office-filters').onsubmit = e => e.preventDefault();
$('office-refresh').onclick = loadOffice;
for (const id of OFFICE_FILTERS) $(id).addEventListener('change', scheduleOffice);
for (const id of ['office-start', 'office-end', 'office-search']) $(id).addEventListener('input', scheduleOffice);
$('office-reset').onclick = () => {
  $('office-filters').reset();
  for (const id of OFFICE_FILTERS) syncCombo(id);
  for (const id of ['office-start', 'office-end']) calendarControls[id].sync();
  scheduleOffice();
};
$('office-prev').onclick = () => { officePage--; loadOffice(); };
$('office-next').onclick = () => { officePage++; loadOffice(); };
$('office-station-rows').onclick = e => {
  const button = e.target.closest('[data-office-station]');
  if (button) setOfficeFilter('office-station', button.dataset.officeStation);
};
$('office-quality').onclick = e => {
  const button = e.target.closest('[data-office-issue]');
  if (button) setOfficeFilter('office-issue', button.dataset.officeIssue);
};

document.addEventListener('keydown', e => {
  if (e.key === 'F2' && !viewOnly && currentView !== 'entries') { setView('entries'); $('barcode').focus(); }
});

for (const id of ['dash-station', 'dash-status', 'dash-grade', 'sort', 'trend-range', 'office-station', 'office-state', 'office-grade', 'office-issue', 'office-trend-range']) enhanceSelect(id);
for (const id of ['dash-start', 'dash-end', 'office-start', 'office-end']) enhanceDate(id);
setView('dashboard');
loadDashboard();
