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
// Station codes instead of full Thai names keep the URL under the host's request-line limit.
const stationFilter = id => chosen($(id)).map(name => name.match(/^\d+(?= )/)?.[0] || name).join('\n');
const FACTORY = 'รวมโรงงาน', STATIONS_ONLY = '__stations__';
const stationOptions = select => [...select.options].filter(o => o.value && o.value !== FACTORY);
function stationsOnly(select) {
  const stations = stationOptions(select);
  return stations.length > 0 && stations.every(o => o.selected) && chosen(select).length === stations.length;
}
function stationText(id) {
  const names = chosen($(id));
  if (names.length > 1) return stationsOnly($(id)) ? `เฉพาะสถานี (${names.length})` : `เลือก ${names.length} สถานี`;
  return names[0] || 'ทุกสถานี';
}
// Puts a fixed menu below (or above) its field; false when the field is scrolled out of view.
function placeMenu(menu, anchor) {
  const r = anchor.getBoundingClientRect(), vv = window.visualViewport;
  const top = vv?.offsetTop || 0, height = vv?.height || innerHeight, width = vv?.width || innerWidth, bottom = top + height;
  if (r.bottom < top || r.top > bottom) return false;
  const below = bottom - r.bottom - 14, above = r.top - top - 14, useAbove = below < 160 && above > below;
  menu.style.width = Math.min(Math.max(r.width, 180), width - 16) + 'px';
  menu.style.left = Math.max(8, Math.min(r.left, width - menu.offsetWidth - 8)) + 'px';
  menu.style.maxHeight = Math.max(80, Math.min(320, useAbove ? above : below)) + 'px';
  menu.style.top = (useAbove ? Math.max(top + 8, r.top - menu.offsetHeight - 6) : r.bottom + 6) + 'px';
  return true;
}
function enhanceSelect(id, { searchable = !['dash-status', 'dash-grade', 'bulk-grade', 'trend-range', 'sort', 'office-state', 'office-grade', 'office-issue', 'office-trend-range'].includes(id) } = {}) {
  const select = $(id), old = comboControls[id];
  if (old?.select === select) return;
  old?.menu.remove(); // the form was rendered again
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

  const close = () => { if (comboControls[id] !== c) return; menu.hidden = true; c.focusIdx = -1; input.setAttribute('aria-expanded', 'false'); syncCombo(id); };
  c.close = close;

  const position = () => {
    if (!menu.hidden && !placeMenu(menu, root)) close();
  };

  const render = () => {
    const q = searchable ? input.value.trim().toLowerCase() : '';
    const all = [...select.options];
    if (multiple) all.splice(1, 0, { value: STATIONS_ONLY, text: 'เฉพาะสถานี (ไม่รวมโรงงาน)' });
    const items = all.filter(o => !q || o.text.toLowerCase().includes(q));
    if (c.focusIdx >= items.length) c.focusIdx = items.length - 1;
    const isOn = o => !multiple ? o.value === select.value : o.value === STATIONS_ONLY ? stationsOnly(select) : o.value ? o.selected : !chosen(select).length;
    menu.innerHTML = items.map((o, idx) =>
      `<button type="button" role="option" aria-selected="${isOn(o)}" data-value="${esc(o.value)}" class="${isOn(o) ? 'selected' : ''}${idx === c.focusIdx ? ' focused' : ''}">${esc(o.text)}</button>`
    ).join('') || '<span class="no-option">ไม่พบตัวเลือก</span>';
  };

  const commit = value => {
    if (multiple) {
      if (value === STATIONS_ONLY) {
        const on = !stationsOnly(select);
        for (const o of select.options) o.selected = on && !!o.value && o.value !== FACTORY;
      } else for (const o of select.options) {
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
  const text = c.select.multiple ? stationText(id) : c.select.options[c.select.selectedIndex]?.text || '';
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
  const placeOpen = () => { for (const ctrl of Object.values(calendarControls)) if (!ctrl.panel.hidden) ctrl.place(); };
  window.addEventListener('scroll', placeOpen, { capture: true, passive: true });
  window.addEventListener('resize', placeOpen);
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
  let cursor = new Date(), pickingMonth = false;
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
    const step = pickingMonth ? 12 : 1, unit = pickingMonth ? 'ปี' : 'เดือน';

    let days = '<div class="calendar-week">' + ['จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส', 'อา'].map(x => `<span>${x}</span>`).join('') + '</div><div class="calendar-days">';
    for (let n = 0; n < first; n++) days += '<span></span>';
    for (let d = 1; d <= last; d++) {
      const iso = `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const cls = [current === iso ? 'selected' : '', today === iso ? 'today' : ''].filter(Boolean).join(' ');
      days += `<button type="button" data-date="${iso}" class="${cls}">${d}</button>`;
    }
    const months = '<div class="calendar-months">' + monthsTh.map((t, i) => `<button type="button" data-pick-month="${i}" class="${i === m ? 'selected' : ''}">${t}</button>`).join('');
    panel.innerHTML =
      `<div class="calendar-presets"><button type="button" data-preset="0">วันนี้</button><button type="button" data-preset="-6">7 วันก่อน</button><button type="button" data-preset="-29">30 วันก่อน</button></div>` +
      `<div class="calendar-head"><button type="button" data-month="-${step}" aria-label="${unit}ก่อนหน้า">‹</button>` +
      `<button type="button" class="calendar-title" aria-expanded="${pickingMonth}" aria-label="เลือกเดือนและปี">${pickingMonth ? y + 543 : `${monthsTh[m]} ${y + 543}`} <span aria-hidden="true">${pickingMonth ? '▴' : '▾'}</span></button>` +
      `<button type="button" data-month="${step}" aria-label="${unit}ถัดไป">›</button></div>` +
      `${pickingMonth ? months : days}</div><button type="button" class="calendar-clear">ล้างวันที่</button>`;
  };

  const open = () => {
    for (const other of Object.values(calendarControls)) { if (other !== ctrl) other.panel.hidden = true; }
    const iso = displayToIso(input.value);
    if (iso) cursor = new Date(iso + 'T00:00:00');
    pickingMonth = false;
    render();
    panel.hidden = false;
    place();
  };

  // Fixed to the viewport so dialogs and cards cannot clip it; phones centre it in CSS instead.
  const place = () => {
    const r = button.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) { panel.hidden = true; return; }
    const below = r.bottom + 8, fits = below + panel.offsetHeight + 8 <= innerHeight;
    panel.style.setProperty('--x', Math.max(8, Math.min(r.left, innerWidth - panel.offsetWidth - 8)) + 'px');
    panel.style.setProperty('--y', (fits ? below : Math.max(8, r.top - panel.offsetHeight - 8)) + 'px');
  };
  ctrl.place = place;

  button.onclick = () => panel.hidden ? open() : (panel.hidden = true);
  panel.onclick = e => {
    const preset = e.target.closest('[data-preset]');
    if (preset) { setIso(shiftIso(Number(preset.dataset.preset))); return; }
    const month = e.target.closest('[data-month]');
    if (month) { cursor = new Date(cursor.getFullYear(), cursor.getMonth() + Number(month.dataset.month), 1); render(); return; }
    if (e.target.closest('.calendar-title')) { pickingMonth = !pickingMonth; render(); return; }
    const picked = e.target.closest('[data-pick-month]');
    if (picked) { cursor = new Date(cursor.getFullYear(), Number(picked.dataset.pickMonth), 1); pickingMonth = false; render(); return; }
    const day = e.target.closest('[data-date]');
    if (day) { setIso(day.dataset.date); return; }
    if (e.target.closest('.calendar-clear')) setIso('');
  };
  sync();
}

// Date + time in one field. The original input stays as the hidden value (YYYY-MM-DDTHH:MM).
const dateTimeControls = {};
function enhanceDateTime(id) {
  const input = $(id), root = document.createElement('div');
  root.className = 'datetime-field';
  root.innerHTML = `<input id="${id}-date" type="text"><input id="${id}-time" type="text" data-time inputmode="numeric" placeholder="ชช:นน" aria-label="เวลา">`;
  input.type = 'text'; input.hidden = true; input.after(root);
  enhanceDate(id + '-date');
  const date = calendarControls[id + '-date'], time = $(id + '-time');
  const sync = () => {
    const [day = '', clock = ''] = input.value.split('T');
    date.input.value = isoToDisplay(day); date.sync();
    time.value = clock.replace(/^(\d\d:\d\d):00$/, '$1');
  };
  root.addEventListener('input', () => {
    const day = date.getIso();
    input.value = day && TIME.test(time.value) ? day + 'T' + time.value : '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  dateTimeControls[id] = { input, sync };
  sync();
}
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

// Refresh what the custom controls show after code or a form reset changed the values behind them.
function syncControls(form) {
  for (const [id, c] of Object.entries(comboControls)) if (form.contains(c.select)) syncCombo(id);
  for (const c of [...Object.values(dateTimeControls), ...Object.values(calendarControls)]) if (form.contains(c.input)) c.sync();
}
document.addEventListener('reset', e => setTimeout(() => syncControls(e.target)));

// [data-time]: digits become HH:MM while typing. [data-list]: free text with suggestions from a <datalist>.
const suggest = { input: null, focus: -1, menu: document.createElement('div') };
suggest.menu.className = 'select-menu'; suggest.menu.hidden = true; suggest.menu.setAttribute('role', 'listbox');
function closeSuggest() { suggest.menu.hidden = true; suggest.input = null; suggest.focus = -1; }
function openSuggest(input) {
  const q = input.value.trim().toLowerCase();
  const items = [...$(input.dataset.list).options].filter(o => o.value.toLowerCase() !== q && `${o.value} ${o.label}`.toLowerCase().includes(q));
  if (!items.length) { closeSuggest(); return; }
  if (suggest.input !== input) suggest.focus = -1;
  suggest.focus = Math.min(suggest.focus, items.length - 1);
  suggest.input = input;
  (input.closest('dialog') || document.body).appendChild(suggest.menu);
  suggest.menu.innerHTML = items.map((o, i) => `<button type="button" role="option" tabindex="-1" aria-selected="${i === suggest.focus}" class="${i === suggest.focus ? 'focused' : ''}" data-value="${esc(o.value)}">${esc(o.label === o.value ? o.value : `${o.value} ${o.label}`)}</button>`).join('');
  suggest.menu.hidden = false;
  placeMenu(suggest.menu, input);
}
function pickSuggest(value) {
  const input = suggest.input;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  closeSuggest();
}
suggest.menu.onmousedown = e => e.preventDefault();
suggest.menu.onclick = e => { const option = e.target.closest('[data-value]'); if (option) pickSuggest(option.dataset.value); };
document.addEventListener('focusin', e => { if (e.target.dataset.list) openSuggest(e.target); else closeSuggest(); });
document.addEventListener('focusout', e => { if (e.target === suggest.input) closeSuggest(); });
window.addEventListener('scroll', e => { if (suggest.input && e.target !== suggest.menu && !placeMenu(suggest.menu, suggest.input)) closeSuggest(); }, { capture: true, passive: true });
document.addEventListener('keydown', e => {
  if (!e.target.dataset?.list) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    suggest.focus = Math.max(0, suggest.focus + (e.key === 'ArrowDown' ? 1 : -1));
    openSuggest(e.target);
    suggest.menu.querySelector('.focused')?.scrollIntoView({ block: 'nearest' });
  } else if (!suggest.input) return;
  else if (e.key === 'Escape') { e.preventDefault(); closeSuggest(); }
  else if (e.key === 'Enter' && suggest.focus >= 0) { e.preventDefault(); pickSuggest(suggest.menu.querySelector('.focused').dataset.value); }
});

// Our own message under the field instead of the browser's validation bubble.
let fieldError;
function clearFieldError() { fieldError?.remove(); fieldError = null; }
document.addEventListener('input', e => {
  clearFieldError();
  if ('time' in e.target.dataset) {
    let digits = e.target.value.replace(/\D/g, '');
    if (digits[0] > 2) digits = '0' + digits;
    e.target.value = digits.slice(0, 6).match(/\d{1,2}/g)?.join(':') || '';
  }
  if (e.target.dataset.list) openSuggest(e.target);
}, true);
document.addEventListener('change', clearFieldError, true);
document.addEventListener('invalid', e => {
  e.preventDefault();
  if (fieldError) return;
  const el = e.target, v = el.validity;
  const next = el.nextElementSibling;
  const box = el.closest('.custom-date, .file-picker') || (next?.matches('.custom-select, .datetime-field') ? next : el);
  fieldError = document.createElement('small');
  fieldError.className = 'field-error'; fieldError.setAttribute('role', 'alert');
  fieldError.textContent = v.badInput ? 'กรุณาใส่ตัวเลข' : v.valueMissing ? (el.type === 'file' ? 'กรุณาเลือกไฟล์' : next?.matches('.datetime-field') ? 'กรุณาเลือกวันที่และใส่เวลา เช่น 08:30' : 'กรุณากรอกช่องนี้')
    : v.rangeUnderflow ? `ต้องไม่น้อยกว่า ${el.min}` : v.stepMismatch ? 'ใส่ทศนิยมได้ไม่เกิน 2 ตำแหน่ง'
    : v.tooShort ? `ต้องมีอย่างน้อย ${el.minLength} ตัวอักษร` : v.patternMismatch ? 'กรุณาใส่เวลา เช่น 08:30' : 'ข้อมูลไม่ถูกต้อง';
  box.after(fieldError);
  (box.matches('input') ? box : box.querySelector('button, input:not([hidden])')).focus();
  const shown = fieldError;
  setTimeout(() => { if (fieldError === shown) shown.scrollIntoView({ block: 'nearest' }); });
}, true);
// Each new attempt starts clean, so the first problem is always the one shown.
document.addEventListener('click', e => { if (e.target.closest('[type="submit"]')) clearFieldError(); }, true);
document.addEventListener('keydown', e => { if (e.key === 'Enter') clearFieldError(); }, true);

// Titles become our own tooltip; the text moves to data-tip so the system one never shows.
const tip = document.createElement('div');
tip.className = 'app-tooltip'; tip.hidden = true;
document.addEventListener('pointerover', e => {
  const el = e.target.closest?.('[title], [data-tip]');
  if (el?.title) { el.dataset.tip = el.title; el.removeAttribute('title'); }
  tip.hidden = !el || e.pointerType === 'touch';
  if (tip.hidden) return;
  tip.textContent = el.dataset.tip;
  (el.closest('dialog') || document.body).appendChild(tip);
  const r = el.getBoundingClientRect();
  tip.style.left = Math.max(8, Math.min(r.left + r.width / 2 - tip.offsetWidth / 2, innerWidth - tip.offsetWidth - 8)) + 'px';
  tip.style.top = (r.bottom + tip.offsetHeight + 8 > innerHeight ? r.top - tip.offsetHeight - 6 : r.bottom + 6) + 'px';
});
for (const type of ['pointerdown', 'scroll']) document.addEventListener(type, () => { tip.hidden = true; }, true);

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
  return items.map((i, idx) =>
    `<div class="bar-item"><div class="bar-item-head"><span class="rank-num">${idx + 1}</span><span class="bar-label" title="${esc(i[label])}">${esc(i[label])}</span><strong>${fmt(i[value])} ${unit}</strong></div>` +
    `<div class="bar-track"><span style="width:${max ? Math.max(0, Number(i[value]) / max * 100) : 0}%"></span></div></div>`
  ).join('');
}

function accentBrandColor() {
  if (typeof getComputedStyle !== 'function') return '#1e7a44';
  return getComputedStyle(document.documentElement).getPropertyValue('--brand').trim() || '#1e7a44';
}

function gradePalette() {
  return [accentBrandColor(), '#111827', '#f59e0b', '#cbd5e1', '#10b981', '#6366f1'];
}

function renderGrades(grades) {
  if (!grades.length) return '<div class="chart-empty">ไม่มีข้อมูลเกรดอ้อยในมุมมองนี้</div>';
  const colors = gradePalette();
  const total = grades.reduce((s, g) => s + Number(g.weight || 0), 0);
  const r = 68, cx = 100, cy = 100, circ = 2 * Math.PI * r;
  const nonZero = grades.filter(g => Number(g.weight || 0) > 0);
  const gap = nonZero.length > 1 ? 6 : 0;
  let offset = 0;

  const arcs = grades.map((g, i) => {
    const w = Number(g.weight || 0);
    const pctVal = total ? w / total : 0;
    const rawLen = pctVal * circ;
    const segLen = Math.max(0, rawLen - gap);
    const dashOffset = -offset;
    offset += rawLen;
    if (segLen <= 0.2) return '';
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${colors[i % colors.length]}" stroke-width="22" stroke-dasharray="${segLen.toFixed(2)} ${(circ - segLen).toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" stroke-linecap="${nonZero.length > 1 ? 'round' : 'butt'}"/>`;
  }).join('');

  const donut = `<div class="donut-wrap">
    <svg class="donut-svg" viewBox="0 0 200 200" role="img" aria-label="สัดส่วนเกรดอ้อย รวม ${esc(fmt(total))} ตัน">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#f1f3f5" stroke-width="22"/>
      <g transform="rotate(-90 ${cx} ${cy})">${arcs}</g>
    </svg>
    <div class="donut-center">
      <strong>${fmt(total, total >= 1000 ? 0 : 1)}</strong>
      <span>ตันรวม</span>
    </div>
  </div>`;

  const legend = `<div class="donut-legend">${grades.map((g, i) => {
    const pctVal = total ? Number(g.weight || 0) / total * 100 : 0;
    return `<div class="donut-legend-item">
      <span class="grade-dot" style="background:${colors[i % colors.length]}"></span>
      <div class="donut-legend-text">
        <span class="donut-legend-name">เกรด ${esc(gradeLabel(g.grade))}</span>
        <small>${fmt(g.weight, 1)} ตัน • <strong>${fmt(pctVal, 1)}%</strong></small>
      </div>
    </div>`;
  }).join('')}</div>`;
  return donut + legend;
}

function miniSparkBars(percent, tone = 'ok') {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  const totalBars = 12, filled = Math.round(clamped / 100 * totalBars);
  const heights = [42, 65, 52, 80, 62, 92, 74, 88, 58, 96, 70, 84];
  const barsHtml = heights.map((h, i) =>
    `<i class="${i < filled ? 'on ' + tone : ''}" style="height:${h}%"></i>`
  ).join('');
  return `<div class="spark-cell"><span class="spark-pct">${fmt(clamped, 1)}%</span><span class="mini-bars" aria-hidden="true">${barsHtml}</span></div>`;
}

function renderDashboardKpis(t) {
  const payTotal = Math.max(0, Number(t.paid_money || 0)) + Math.max(0, Number(t.unpaid_money || 0));
  const paidPct = payTotal ? Math.max(0, Number(t.paid_money || 0)) / payTotal * 100 : 0;
  const okRate = t.count ? Number(t.ok_rate || 0) : 0;
  const profitNeg = Number(t.profit || 0) < 0;

  return `<div class="kpi-strip">
    <article class="kpi-cell">
      <div class="kpi-label">น้ำหนักอ้อยสุทธิ</div>
      <div class="kpi-value">${fmt(t.weight)} <em>ตัน</em></div>
      <div class="kpi-meta"><span class="trend-pill neutral">เฉลี่ย ${fmt(t.avg_weight)}</span><span>ตัน / บิล</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">จำนวนบิลรับอ้อย</div>
      <div class="kpi-value">${fmt(t.count, 0)} <em>บิล</em></div>
      <div class="kpi-meta"><span class="trend-pill ${okRate >= 90 ? 'up' : okRate > 0 ? 'warn' : 'neutral'}">↗ OK ${t.count ? fmt(okRate, 1) + '%' : '—'}</span><span>${fmt(t.ok, 0)} บิล</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">CCS เฉลี่ย</div>
      <div class="kpi-value">${fmt(t.avg_ccs)} <em>CCS</em></div>
      <div class="kpi-meta"><span class="trend-pill ${t.unpriced ? 'warn' : 'neutral'}">รอราคา ${fmt(t.unpriced, 0)}</span><span>ถ่วงตามน้ำหนัก</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">ยอดเงินจ่ายรวม</div>
      <div class="kpi-value">${fmt(t.money, 0)} <em>บ.</em></div>
      <div class="kpi-meta"><span class="trend-pill neutral">${fmt(t.avg_price)}</span><span>บาท / ตัน</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">กำไร / ขาดทุนสุทธิ</div>
      <div class="kpi-value ${profitNeg ? 'is-neg' : ''}">${profitNeg ? '−' : ''}${fmt(Math.abs(t.profit), 0)} <em>บ.</em></div>
      <div class="kpi-meta"><span class="trend-pill ${profitNeg ? 'down' : 'up'}">${profitNeg ? '↘ ขาดทุน' : '↗ กำไร'}</span><span>จ่ายแล้ว ${payTotal ? fmt(paidPct, 1) + '%' : '—'}</span></div>
    </article>
  </div>`;
}

function renderDashboardPaymentSummary(t) {
  const payTotal = Math.max(0, Number(t.paid_money || 0)) + Math.max(0, Number(t.unpaid_money || 0));
  const paidPct = payTotal ? Math.max(0, Number(t.paid_money || 0)) / payTotal * 100 : 0;
  const unpaidPct = payTotal ? 100 - paidPct : 0;
  return `<div class="compact-summary">
    <div class="compact-summary-head">
      <span>ความคืบหน้าการจ่ายเงิน</span>
      <strong>${payTotal ? fmt(paidPct, 1) + '%' : '—'}</strong>
    </div>
    <div class="stacked-bar" aria-hidden="true">
      <span class="stacked-seg seg-paid" style="width:${paidPct}%"></span>
      <span class="stacked-seg seg-unpaid" style="width:${unpaidPct}%"></span>
    </div>
    <div class="compact-metrics">
      <div><span>จ่ายจริง</span><strong class="pos">${fmt(t.paid_money, 0)} บ.</strong></div>
      <div><span>ค้างจ่าย</span><strong>${fmt(t.unpaid_money, 0)} บ.</strong></div>
      <div><span>กำไรรวม</span><strong class="pos">${fmt(t.profit_positive, 0)} บ.</strong></div>
      <div><span>ขาดทุนรวม</span><strong class="${t.loss ? 'neg' : ''}">${fmt(t.loss, 0)} บ.</strong></div>
    </div>
  </div>`;
}

function renderDashboardSkeleton() {
  $('dash-kpis').innerHTML = `<div class="kpi-strip">${'<div class="kpi-cell"><div class="skeleton skeleton-line"></div><div class="skeleton skeleton-line" style="height:28px"></div></div>'.repeat(5)}</div>`;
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
    // Claimed % needs the factory's full bill list; entries only hold bills already brought in.
    const [data, office] = await Promise.all([
      api('/api/dashboard?' + params),
      api('/api/office-bills?' + new URLSearchParams({ station: filters.station, start: filters.start, end: filters.end, grade: gradeLabel(filters.grade) })).catch(() => null),
    ]);
    if (version !== dashboardVersion) return;
    options('dash-station', data.available_stations, 'ทุกสถานี');
    options('dash-grade', data.available_grades, 'ทุกเกรด');
    const t = data.totals;
    $('dash-context').textContent = `สรุปจาก ${fmt(t.count, 0)} / ${fmt(data.bounds.total, 0)} บิล • ${stationText('dash-station')} • ${filters.start ? dateLabel(filters.start) : 'ตั้งแต่เริ่มต้น'} ถึง ${filters.end ? dateLabel(filters.end) : 'ล่าสุด'} • ${filters.status || 'ทุกสถานะ'} • ${filters.grade ? 'เกรด ' + filters.grade : 'ทุกเกรด'}`;
    $('dash-kpis').innerHTML = renderDashboardKpis(t);
    const paySum = $('dash-payment-summary');
    if (paySum) paySum.innerHTML = renderDashboardPaymentSummary(t);
    updateTrend(data.daily, filters);
    $('dash-ranking').innerHTML = bars(data.stations.slice(0, 10), 'station', 'weight', 'ตัน');
    $('dash-quality').innerHTML =
      `<button type="button" class="quality-row clickable" data-issue="not_found"><span>บิลไม่พบข้อมูล</span><strong class="q-pill ${t.not_found ? 'danger-num' : ''}">${fmt(t.not_found, 0)} บิล ›</strong></button>` +
      `<button type="button" class="quality-row clickable" data-issue="unpriced"><span>บิลรอตรวจราคา</span><strong class="q-pill ${t.unpriced ? 'attention' : ''}">${fmt(t.unpriced, 0)} บิล ›</strong></button>` +
      `<button type="button" class="quality-row clickable" data-issue="pending"><span>บิลรอตรวจ</span><strong class="q-pill ${t.pending ? 'attention' : ''}">${fmt(t.pending, 0)} บิล ›</strong></button>` +
      `<button type="button" class="quality-row clickable" data-issue="payment_review"><span>บิลรอยืนยันยอดเดิม</span><strong class="q-pill ${t.payment_review ? 'attention' : ''}">${fmt(t.payment_review, 0)} บิล ›</strong></button>` +
      `<div class="quality-row"><span>ส่วนต่างหลังจ่าย / วันที่อ่านไม่ได้</span><strong>${fmt(t.payment_difference, 0)} บ. • ${fmt(t.undated, 0)} บิล</strong></div>` +
      `<div class="quality-row"><span>น้ำมันรวม</span><strong>${fmt(t.oil, 0)} บ. (${fmt(t.liters, 0)} ล.)</strong></div>`;
    $('dash-grades').innerHTML = renderGrades(data.grades);
    const claimed = new Map((office?.stations || []).map(s => [s.station, pct(claimedCount(s), s.count)]));
    $('dash-station-rows').innerHTML = data.stations.map((s, idx) =>
      `<tr><td class="row-no">#${idx + 1}</td>` +
      `<td><button type="button" class="station-link" data-dash-station="${esc(s.station)}">${esc(s.station)}</button></td>` +
      `<td class="num">${fmt(s.count, 0)}</td><td class="num">${fmt(s.weight)}</td><td class="num">${fmt(s.avg_ccs)}</td>` +
      `<td class="num">${fmt(s.oil, 0)}</td><td class="num amount">${fmt(s.money, 0)}</td><td class="num">${profitCell(s.profit)}</td>` +
      `<td class="num">${claimed.has(s.station) ? miniSparkBars(claimed.get(s.station), 'accent') : '—'}</td></tr>`
    ).join('') || '<tr><td colspan="9" class="chart-empty">ไม่มีข้อมูลที่ตรงกับตัวกรอง</td></tr>';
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

const OFFICE_STATES = { waiting: 'ยังไม่มาเบิก', received: 'มาเบิกแล้ว', debt: 'นำไปใช้หนี้', lost: 'บิลหาย', paid: 'จ่ายแล้ว' };
const STATE_TONES = { waiting: 'warning', received: 'info', debt: 'debt', lost: 'danger', paid: '' };
const claimedCount = s => s.received + s.paid;
const billStateChange = (before, after) => `${OFFICE_STATES[before.state]} → ${OFFICE_STATES[after.state]} • เหตุผล: ${after.reason ?? '—'}`;
const OFFICE_FILTERS = ['office-station', 'office-state', 'office-grade', 'office-issue'];
let officePage = 1, officeVersion = 0, officeTimer;
const pct = (part, whole) => whole ? part * 100 / whole : 0;

function renderOfficeKpis(t) {
  const came = claimedCount(t);
  const camePct = pct(came, t.count);
  return `<div class="kpi-strip">
    <article class="kpi-cell">
      <div class="kpi-label">น้ำหนักอ้อยสุทธิ</div>
      <div class="kpi-value">${fmt(t.weight)} <em>ตัน</em></div>
      <div class="kpi-meta"><span class="trend-pill neutral">เฉลี่ย ${fmt(t.avg_weight)}</span><span>ตัน / บิล</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">จำนวนบิลโรงงาน</div>
      <div class="kpi-value">${fmt(t.count, 0)} <em>บิล</em></div>
      <div class="kpi-meta"><span class="trend-pill ${camePct >= 80 ? 'up' : camePct > 0 ? 'warn' : 'neutral'}">↗ มาเบิก ${t.count ? fmt(camePct, 1) + '%' : '—'}</span><span>${fmt(t.stations, 0)} สถานี</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">CCS เฉลี่ย</div>
      <div class="kpi-value">${fmt(t.avg_ccs)} <em>CCS</em></div>
      <div class="kpi-meta"><span class="trend-pill ${t.no_ccs ? 'warn' : 'up'}">ไม่มี CCS ${fmt(t.no_ccs, 0)}</span><span>ถ่วงตามน้ำหนัก</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">ค่าน้ำมันรวม</div>
      <div class="kpi-value">${fmt(t.oil, 0)} <em>บ.</em></div>
      <div class="kpi-meta"><span class="trend-pill neutral">${fmt(t.liters, 0)} ลิตร</span><span>${t.first_date ? dateLabel(t.last_date) : 'ไม่มีวันที่'}</span></div>
    </article>
    <article class="kpi-cell">
      <div class="kpi-label">ยังไม่มาเบิก</div>
      <div class="kpi-value ${t.waiting ? 'is-neg' : ''}">${fmt(t.waiting, 0)} <em>บิล</em></div>
      <div class="kpi-meta"><span class="trend-pill ${t.overdue ? 'down' : 'neutral'}">เกิน 3 วัน ${fmt(t.overdue, 0)}</span><span>${fmt(t.waiting_weight, 1)} ตัน</span></div>
    </article>
  </div>`;
}

function renderOfficeClaimSummary(t) {
  const came = claimedCount(t), cameWeight = t.received_weight + t.paid_weight;
  const share = [['seg-unpaid', t.waiting], ['seg-received', t.received], ['seg-debt', t.debt], ['seg-lost', t.lost], ['seg-paid', t.paid]]
    .map(([cls, n]) => `<span class="stacked-seg ${cls}" style="width:${pct(n, t.count)}%"></span>`).join('');
  return `<div class="compact-summary">
    <div class="compact-summary-head">
      <span>ความคืบหน้าการมาเบิกเงิน</span>
      <strong>${t.count ? fmt(pct(came, t.count), 1) + '%' : '—'}</strong>
    </div>
    <div class="stacked-bar" aria-hidden="true">${share}</div>
    <div class="compact-metrics">
      <div><span>ยังไม่มาเบิก</span><strong>${fmt(t.waiting, 0)} บิล</strong></div>
      <div><span>มาเบิก (ยังไม่จ่าย)</span><strong>${fmt(t.received, 0)} บิล</strong></div>
      <div><span>นำไปใช้หนี้</span><strong>${fmt(t.debt, 0)} บิล</strong></div>
      <div><span>บิลหาย</span><strong class="${t.lost ? 'neg' : ''}">${fmt(t.lost, 0)} บิล</strong></div>
      <div><span>จ่ายแล้ว</span><strong class="pos">${fmt(t.paid, 0)} บิล</strong></div>
      <div><span>รวมมาเบิก</span><strong>${fmt(cameWeight, 1)} ตัน</strong></div>
    </div>
  </div>`;
}

function officeQuality(t) {
  const row = (issue, label, value, tone) =>
    `<button type="button" class="quality-row clickable" data-office-issue="${issue}"><span>${label}</span>` +
    `<strong class="q-pill ${value ? tone : ''}">${fmt(value, 0)} บิล ›</strong></button>`;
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
    const active = [filters.station && stationText('office-station'), filters.start && 'ตั้งแต่ ' + dateLabel(filters.start), filters.end && 'ถึง ' + dateLabel(filters.end),
      filters.state && OFFICE_STATES[filters.state], filters.grade && 'เกรด ' + filters.grade,
      filters.issue && $('office-issue').selectedOptions[0].text, filters.search && `ค้นหา "${filters.search}"`].filter(Boolean);
    $('office-context').textContent = `แสดง ${fmt(t.count, 0)} จาก ${fmt(data.bounds.total, 0)} บิล • ${active.join(' • ') || 'ไม่มีตัวกรอง'}` +
      (data.office ? ` • ข้อมูลอัปเดตล่าสุด ${stamp(data.office.sent_at)}` : '');
    $('office-kpis').innerHTML = renderOfficeKpis(t);
    const claimSum = $('office-claim-summary');
    if (claimSum) claimSum.innerHTML = renderOfficeClaimSummary(t);
    window.updateOfficeTrend(data.daily);
    $('office-ranking').innerHTML = bars(data.stations.slice(0, 10), 'station', 'weight', 'ตัน');
    $('office-quality').innerHTML = officeQuality(t);
    $('office-grades').innerHTML = renderGrades(data.grades);
    $('office-station-rows').innerHTML = data.stations.map((s, idx) =>
      `<tr><td class="row-no">#${idx + 1}</td>` +
      `<td><button type="button" class="station-link" data-office-station="${esc(s.station)}">${esc(s.station)}</button></td>` +
      `<td class="num">${fmt(s.count, 0)}</td><td class="num">${fmt(s.weight)}</td><td class="num">${fmt(s.avg_ccs)}</td>` +
      `<td class="num">${fmt(s.oil, 0)}</td><td class="num">${fmt(s.waiting, 0)}</td><td class="num">${fmt(s.received, 0)}</td>` +
      `<td class="num">${fmt(s.debt, 0)}</td><td class="num">${fmt(s.lost, 0)}</td><td class="num">${fmt(s.paid, 0)}</td><td class="num">${miniSparkBars(pct(claimedCount(s), s.count), 'accent')}</td></tr>`
    ).join('') || '<tr><td colspan="12" class="chart-empty">ไม่มีข้อมูลที่ตรงกับตัวกรอง</td></tr>';
    $('office-rows').innerHTML = data.rows.map(r => {
      const d = r.data, quota = typeof d[0] === 'number' ? String(Math.trunc(d[0])) : d[0];
      return `<tr><td><strong>${esc(r.bill)}</strong><small>${esc(quota ?? '')}</small></td>` +
        `<td>${r.bill_date ? dateLabel(r.bill_date) : esc(d[2] ?? '—')}<small>${esc(r.station)}</small></td>` +
        `<td>${esc(d[6] ?? '')}</td><td class="num">${fmt(d[4], 3)}</td>` +
        `<td class="num">${d[5] == null ? '—' : fmt(d[5])}<small>เกรด ${esc(gradeLabel(d[3] ?? ''))}</small></td>` +
        `<td class="num">${fmt(d[7])}<small>${fmt(d[8])} ลิตร</small></td>` +
        `<td>${viewOnly || r.state === 'paid'
          ? `<span class="status ${STATE_TONES[r.state]}">${OFFICE_STATES[r.state]}</span>`
          : `<button type="button" class="status ${STATE_TONES[r.state]}" data-bill-state="${r.state}" data-bill="${esc(r.bill)}" aria-label="แก้การมาเบิกบิล ${esc(r.bill)} ตอนนี้ ${OFFICE_STATES[r.state]}">${OFFICE_STATES[r.state]}</button>`
        }${r.reason && r.state !== 'paid' ? `<small class="station-cell" title="${esc(r.reason)}">แก้เอง: ${esc(r.reason)}</small>` : ''}</td></tr>`;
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

let stateBill = '';
$('office-rows').onclick = async e => {
  const button = e.target.closest('[data-bill-state]');
  if (!button) return;
  const bill = stateBill = button.dataset.bill;
  $('state-bill').textContent = 'บิล ' + bill;
  $('state-form').reset();
  $('state-form').elements.state.value = button.dataset.billState;
  $('state-message').textContent = '';
  $('state-history').textContent = 'กำลังโหลด…';
  $('state-dialog').showModal();
  let html;
  try {
    const { history } = await api('/api/bill-state?' + new URLSearchParams({ bill }));
    html = history.map(h => `<p class="hint">${esc(localStamp(h.created))} • ${esc(billStateChange(JSON.parse(h.before_data), JSON.parse(h.after_data)))}</p>`).join('') || '<p class="hint">ยังไม่เคยแก้เอง</p>';
  } catch (error) { html = `<p class="hint">โหลดประวัติไม่สำเร็จ: ${esc(error.message)}</p>`; }
  if (stateBill === bill) $('state-history').innerHTML = html;
};
$('state-form').onsubmit = async e => {
  e.preventDefault();
  e.submitter.disabled = true;
  try {
    await api('/api/bill-state', { bill: stateBill, state: $('state-form').elements.state.value, reason: $('state-reason').value });
    $('state-dialog').close();
    toast('บันทึกสถานะแล้ว', 'success');
    loadOffice();
  } catch (error) { $('state-message').textContent = error.message; }
  finally { e.submitter.disabled = false; }
};

const MISSING_GROUPS = [
  ['dropped', 'น่าจะตกหล่น', 'มีบิลเลขถัดไปยิงแล้ว แต่ใบเหล่านี้ยังไม่ได้ยิง'],
  ['other', 'โควตาที่ไม่เคยยิงในสถานีนี้', 'ตรวจก่อนว่าเป็นบิลของเราหรือไม่'],
  ['pending', 'น่าจะยังยิงไม่ถึง', 'เลขบิลอยู่ถัดจากใบล่าสุดที่ยิงของสถานี'],
];
const billRow = (r, extra = '') => `<tr><td><strong>${esc(r.bill)}</strong></td><td>${esc(r.station)}</td>` +
  `<td>${r.bill_date ? dateLabel(r.bill_date) : '—'}</td><td>${esc(r.quota)}</td><td class="num">${fmt(r.weight, 3)}</td>${extra}</tr>`;
const billTable = (rows, extra = '') => `<div class="table-wrap"><table><thead><tr><th>เลขที่บิล</th><th>สถานี</th><th>วันที่</th>` +
  `<th>โควตา</th><th class="num">น้ำหนัก (ตัน)</th>${extra}</tr></thead><tbody>${rows}</tbody></table></div>`;

function renderMissing(d) {
  const metric = (label, value, cls = '') => `<div class="metric-item"><span>${label}</span><strong class="${cls}">${value}</strong></div>`;
  const signed = n => (n > 0 ? '+' : n < 0 ? '−' : '') + fmt(Math.abs(n), 3) + ' ตัน';
  const g = d.groups, compared = d.hand !== null;
  let html = '<div class="metric-grid">' + metric('ยอดในโปรแกรม', `${fmt(d.system.weight, 3)} ตัน • ${fmt(d.system.count, 0)} บิล`);
  if (compared) html += metric('ยอดคิดมือ', fmt(d.hand, 3) + ' ตัน') +
    metric('ส่วนต่าง (คิดมือ − โปรแกรม)', signed(d.diff), Math.abs(d.diff) > 0.01 ? 'neg' : 'pos');
  html += metric('น่าจะตกหล่น', `${fmt(g.dropped.weight, 3)} ตัน • ${fmt(g.dropped.count, 0)} บิล`);
  if (compared && d.diff > 0.01) html += metric('ส่วนต่างที่เหลือถ้ายิงบิลตกหล่นครบ', signed(d.remaining));
  html += '</div>';
  if (d.matches.length) html += '<h3>บิลที่น้ำหนักตรงกับส่วนต่าง</h3><p class="muted">อาจตรงกันโดยบังเอิญ ใช้เป็นจุดเริ่มตรวจเท่านั้น ใบที่ยิงแล้วอาจถูกบวกซ้ำหรือบวกขาดในยอดคิดมือ</p>' +
    billTable(d.matches.map(r => billRow(r, `<td>${r.received ? 'มาเบิกแล้ว' : 'ยังไม่มาเบิก'}</td>`)).join(''), '<th>สถานะ</th>');
  for (const [key, title, note] of MISSING_GROUPS) {
    if (!g[key].count) continue;
    html += `<details ${key === 'dropped' ? 'open' : ''}><summary><strong>${title}</strong> ${fmt(g[key].count, 0)} บิล • ${fmt(g[key].weight, 3)} ตัน</summary>` +
      `<p class="muted">${note}</p>${billTable(g[key].rows.map(r => billRow(r)).join(''))}</details>`;
  }
  if (g.unused.count) html += `<p class="muted">ไม่นับบิลของสถานีที่ไม่เคยยิงเลย ${fmt(g.unused.count, 0)} บิล (${fmt(g.unused.weight, 3)} ตัน)</p>`;
  return html;
}

let missingReady = false;
async function loadMissing() {
  $('missing-submit').disabled = true;
  $('missing-result').innerHTML = '<div class="skeleton skeleton-line"></div>';
  try {
    const d = await api('/api/missing-bills?' + new URLSearchParams({ station: stationFilter('missing-station'), hand: $('missing-hand').value }));
    options('missing-station', d.stations, 'ทุกสถานี');
    $('missing-result').innerHTML = renderMissing(d);
    labelTableRows();
  } catch (error) {
    $('missing-result').innerHTML = `<div class="error-banner">${esc(error.message)}</div>`;
  } finally { $('missing-submit').disabled = false; }
}
$('missing-open').onclick = $('dash-missing-open').onclick = async () => {
  $('missing-dialog').showModal();
  await loadMissing();
  if (missingReady || !stationOptions($('missing-station')).length) return;
  // First open: start with every station ticked and the factory left out, since its total is kept separately.
  missingReady = true;
  for (const o of stationOptions($('missing-station'))) o.selected = true;
  syncCombo('missing-station');
  loadMissing();
};
$('missing-form').onsubmit = e => { e.preventDefault(); loadMissing(); };

document.addEventListener('keydown', e => {
  if (e.key === 'F2' && !viewOnly && currentView !== 'entries') { setView('entries'); $('barcode').focus(); }
});

for (const id of ['dash-station', 'dash-status', 'dash-grade', 'sort', 'trend-range', 'office-station', 'office-state', 'office-grade', 'office-issue', 'office-trend-range', 'missing-station']) enhanceSelect(id);
for (const id of ['dash-start', 'dash-end', 'office-start', 'office-end']) enhanceDate(id);
enhanceDateTime('office-sent-at');
setView('dashboard');
loadDashboard();
