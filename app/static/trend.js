/* Civil-date range filtering and lossless daily aggregation, with an automatically fitted chart. */
const TREND_DAY = 86400000;
function trendDay(value) { return Math.floor(Date.parse(value + 'T00:00:00Z') / TREND_DAY); }
function trendIso(day) { return new Date(Math.round(day) * TREND_DAY).toISOString().slice(0, 10); }
function trendToday() { const now = new Date(); return Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / TREND_DAY); }
function trendMonthStart(day, months) {
  const d = new Date(day * TREND_DAY), year = d.getUTCFullYear(), month = d.getUTCMonth() - months;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Math.floor(Date.UTC(year, month, Math.min(d.getUTCDate(), last)) / TREND_DAY) + 1;
}

class TrendModel {
  constructor(today = trendToday()) {
    this.today = today;
    this.rows = [];
    this.preset = 'all';
    this.view = { x0: today - 6.5, xSpan: 7, y0: 0, ySpan: 1 };
  }
  update(rows) {
    this.rows = rows.map(r => ({ ...r, day: trendDay(r.date) })).filter(r => Number.isFinite(r.day)).sort((a, b) => a.day - b.day);
    this.reset();
  }
  presetBounds() {
    const end = this.today;
    let start;
    if (this.preset === 'all') return this.rows.length ? { start: this.rows[0].day, end: this.rows.at(-1).day } : { start: end - 6, end };
    if (this.preset === 'today') start = end;
    else if (this.preset === '7d') start = end - 6;
    else start = trendMonthStart(end, { '1m': 1, '3m': 3, '6m': 6, '1y': 12 }[this.preset] || 1);
    return { start, end };
  }
  select(preset) { this.preset = preset; this.reset(); }
  reset() {
    const range = this.presetBounds();
    this.view.x0 = range.start - 0.5;
    this.view.xSpan = Math.max(1, range.end - range.start + 1);
    this.fit();
  }
  groups(maxBars = 140) {
    const first = Math.ceil(this.view.x0), last = Math.floor(this.view.x0 + this.view.xSpan);
    const bin = Math.max(1, Math.ceil((last - first + 1) / maxBars)), groups = [];
    for (let start = first; start <= last; start += bin) groups.push({ start, end: Math.min(last, start + bin - 1), weight: 0, count: 0 });
    for (const row of this.rows) {
      if (row.day < first || row.day > last) continue;
      const group = groups[Math.floor((row.day - first) / bin)];
      if (group) { group.weight += Number(row.weight) || 0; group.count += Number(row.count) || 0; }
    }
    return groups;
  }
  fit(maxBars = 140) {
    this.view.y0 = 0;
    this.view.ySpan = Math.max(1, ...this.groups(maxBars).map(r => r.weight)) * 1.18;
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { TrendModel, trendDay, trendIso, trendMonthStart };

function buildSmoothPath(points, baselineY) {
  if (!points.length) return '';
  if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  const clampY = y => Math.min(baselineY, y);
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function mountTrend(ids) {
  const model = new TrendModel(), area = $(ids.area), tooltip = $('chart-tooltip');
  let svg, plot, groups = [], points = [], frame = 0, touchStart, activeIdx = -1, periodAvg = 0;
  let mode = 'spline';
  try {
    const saved = localStorage.getItem('cane-trend-mode-' + ids.area);
    if (saved === 'bar' || saved === 'spline') mode = saved;
  } catch {}

  const label = day => new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'short', year: '2-digit', timeZone: 'UTC' }).format(new Date(Math.round(day) * TREND_DAY));
  const brandHex = () => getComputedStyle(document.documentElement).getPropertyValue('--brand').trim() || '#1e7a44';

  const modeWrap = document.querySelector(`.chart-mode-toggle[data-trend-mode="${ids.area}"]`);
  const syncModeButtons = () => {
    if (!modeWrap) return;
    modeWrap.querySelectorAll('[data-mode]').forEach(btn => {
      const on = btn.dataset.mode === mode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    });
  };
  if (modeWrap) {
    syncModeButtons();
    modeWrap.onclick = e => {
      const btn = e.target.closest('[data-mode]');
      if (!btn || btn.dataset.mode === mode) return;
      mode = btn.dataset.mode;
      try { localStorage.setItem('cane-trend-mode-' + ids.area, mode); } catch {}
      syncModeButtons();
      schedule();
    };
  }

  function highlight(index) {
    if (!svg || activeIdx === index) return;
    if (activeIdx >= 0) {
      svg.querySelector(`.trend-bar[data-bar="${activeIdx}"]`)?.classList.remove('active');
    }
    activeIdx = index;
    const hoverGroup = svg.querySelector('.trend-hover-layer');
    if (activeIdx >= 0) {
      svg.querySelector(`.trend-bar[data-bar="${activeIdx}"]`)?.classList.add('active');
      if (hoverGroup && mode === 'spline' && points[activeIdx]) {
        const pt = points[activeIdx], bandW = Math.max(14, Math.min(34, plot.w / Math.max(8, points.length)));
        hoverGroup.innerHTML =
          `<rect x="${(pt.x - bandW / 2).toFixed(1)}" y="${pt.y.toFixed(1)}" width="${bandW.toFixed(1)}" height="${Math.max(0, plot.top + plot.h - pt.y).toFixed(1)}" rx="6" fill="url(#${ids.area}-band)"/>` +
          `<line x1="${pt.x.toFixed(1)}" x2="${pt.x.toFixed(1)}" y1="${plot.top}" y2="${plot.top + plot.h}" class="trend-hover-line"/>` +
          `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="5.5" class="trend-active-dot"/>`;
      }
    } else if (hoverGroup) {
      hoverGroup.innerHTML = '';
    }
  }

  function draw() {
    frame = 0;
    activeIdx = -1;
    const width = Math.max(260, area.clientWidth);
    const compact = width < 480;
    const height = compact ? 196 : 268;
    plot = { width, height, left: compact ? 38 : 48, top: 28, w: width - (compact ? 48 : 64), h: height - 54 };
    const maxBars = mode === 'spline'
      ? Math.max(24, Math.min(72, Math.floor(plot.w / 9)))
      : Math.max(35, Math.min(120, Math.floor(plot.w / 6)));
    model.fit(maxBars);
    groups = model.groups(maxBars);

    if (!svg || !area.contains(svg)) {
      area.innerHTML = '<svg class="static-trend" role="img" aria-label="น้ำหนักรับอ้อยตามวันที่บิล แตะหรือวางเมาส์เพื่อดูรายละเอียด"></svg>';
      svg = area.querySelector('svg');
      bind();
    }

    const accent = brandHex();
    const v = model.view;
    const x = day => plot.left + (day - v.x0) / v.xSpan * plot.w;
    const y = value => plot.top + plot.h - value / v.ySpan * plot.h;
    const baselineY = plot.top + plot.h;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.style.height = height + 'px';

    let content = `<defs>
      <linearGradient id="${ids.area}-area" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.22"/>
        <stop offset="85%" stop-color="${accent}" stop-opacity="0.03"/>
        <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="${ids.area}-band" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.42"/>
        <stop offset="100%" stop-color="${accent}" stop-opacity="0.04"/>
      </linearGradient>
    </defs>`;

    for (let i = 0; i <= 4; i++) {
      const value = v.ySpan * i / 4, Y = y(value);
      content += `<line x1="${plot.left}" x2="${plot.left + plot.w}" y1="${Y.toFixed(1)}" y2="${Y.toFixed(1)}" class="trend-grid-line"/>` +
        `<text x="${plot.left - 8}" y="${(Y + 4).toFixed(1)}" text-anchor="end" class="axis-label">${esc(fmt(value, Math.abs(value) < 10 ? 1 : 0))}</text>`;
    }

    const first = Math.ceil(v.x0), last = Math.floor(v.x0 + v.xSpan);
    const maxTicks = compact ? 2 : Math.floor(plot.w / 108);
    const ticks = Math.min(Math.max(1, last - first), Math.max(2, maxTicks));
    const tickDays = first === last ? [first] : Array.from({ length: ticks + 1 }, (_, i) => first + (last - first) * i / ticks);
    for (let i = 0; i < tickDays.length; i++) {
      const day = tickDays[i], X = x(day);
      content += `<text x="${X.toFixed(1)}" y="${height - 10}" text-anchor="${i === 0 ? 'start' : i === ticks ? 'end' : 'middle'}" class="axis-label">${esc(label(day))}</text>`;
    }

    const totalWeight = groups.reduce((s, r) => s + r.weight, 0);
    const totalCount = groups.reduce((s, r) => s + r.count, 0);
    const activeBins = groups.filter(r => r.count > 0).length;
    periodAvg = activeBins ? totalWeight / activeBins : 0;

    points = groups.map(row => ({
      x: x((row.start + row.end) / 2),
      y: y(row.weight),
      weight: row.weight,
      count: row.count
    }));

    if (mode === 'spline' && totalCount > 0) {
      let peakIdx = 0;
      for (let i = 1; i < groups.length; i++) {
        if (groups[i].weight > groups[peakIdx].weight) peakIdx = i;
      }
      const peak = points[peakIdx];
      if (peak && peak.weight > 0) {
        const bandW = Math.max(16, Math.min(34, plot.w / Math.max(8, points.length)));
        content += `<rect class="trend-peak-band" x="${(peak.x - bandW / 2).toFixed(1)}" y="${peak.y.toFixed(1)}" width="${bandW.toFixed(1)}" height="${Math.max(0, baselineY - peak.y).toFixed(1)}" rx="6" fill="url(#${ids.area}-band)"/>`;
      }

      const lineD = buildSmoothPath(points, baselineY);
      if (points.length > 1) {
        const areaD = `${lineD} L ${points.at(-1).x.toFixed(1)} ${baselineY.toFixed(1)} L ${points[0].x.toFixed(1)} ${baselineY.toFixed(1)} Z`;
        content += `<path d="${areaD}" fill="url(#${ids.area}-area)"/>`;
        content += `<path d="${lineD}" fill="none" stroke="${accent}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`;
      }

      if (peak && peak.weight > 0) {
        const badgeText = `↗ ${fmt(peak.weight, peak.weight >= 100 ? 0 : 1)} ตัน`;
        const pillW = Math.max(66, badgeText.length * 6.8 + 16);
        const pillX = Math.max(plot.left, Math.min(peak.x - pillW / 2, plot.left + plot.w - pillW));
        const pillY = Math.max(2, peak.y - 30);
        content += `<circle cx="${peak.x.toFixed(1)}" cy="${peak.y.toFixed(1)}" r="4.5" class="trend-peak-dot"/>` +
          `<g class="trend-peak-badge"><rect x="${pillX.toFixed(1)}" y="${pillY.toFixed(1)}" width="${pillW.toFixed(1)}" height="22" rx="11" fill="${accent}"/>` +
          `<text x="${(pillX + pillW / 2).toFixed(1)}" y="${(pillY + 14.5).toFixed(1)}" text-anchor="middle" fill="#ffffff" font-size="11" font-weight="650">${esc(badgeText)}</text></g>`;
      }
      content += '<g class="trend-hover-layer"></g>';
    } else if (mode === 'bar') {
      groups.forEach((row, index) => {
        const left = x(row.start - 0.36), right = x(row.end + 0.36);
        const barW = Math.max(3, right - left);
        const barH = row.weight > 0 ? Math.max(3, baselineY - y(row.weight)) : 0;
        const barY = baselineY - barH;
        if (barH > 0) content += `<rect class="trend-bar" data-bar="${index}" x="${left.toFixed(1)}" y="${barY.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="4"/>`;
      });
    }

    if (totalWeight > 0 && activeBins > 1) {
      const avgY = y(periodAvg);
      content += `<line x1="${plot.left}" x2="${plot.left + plot.w}" y1="${avgY.toFixed(1)}" y2="${avgY.toFixed(1)}" class="trend-avg-line"/>` +
        `<text x="${plot.left + plot.w - 4}" y="${Math.max(plot.top + 12, avgY - 5).toFixed(1)}" text-anchor="end" class="trend-avg-label">เฉลี่ย ${esc(fmt(periodAvg, 1))} ตัน</text>`;
    }

    groups.forEach((row, index) => {
      const hitLeft = x(row.start - 0.5), hitW = Math.max(6, x(row.end + 0.5) - hitLeft);
      content += `<rect class="trend-hit" tabindex="0" data-index="${index}" aria-label="${esc(label(row.start))} น้ำหนัก ${esc(fmt(row.weight))} ตัน จำนวน ${esc(fmt(row.count, 0))} บิล" x="${hitLeft.toFixed(1)}" y="${plot.top}" width="${hitW.toFixed(1)}" height="${plot.h}"/>`;
    });

    if (!totalCount) content += `<text x="${plot.left + plot.w / 2}" y="${plot.top + plot.h / 2}" text-anchor="middle" class="trend-empty-label">ไม่มีบิลในช่วงเวลานี้</text>`;
    svg.innerHTML = content;

    const range = model.presetBounds();
    $(ids.period).textContent = label(range.start) + ' – ' + label(range.end);
    $(ids.summary).textContent = `${label(range.start)} – ${label(range.end)} • ${fmt(totalWeight)} ตัน • ${fmt(totalCount, 0)} บิล${groups.some(r => r.end > r.start) ? ' • รวมหลายวันต่อจุด' : ''}`;
  }

  function schedule() { tooltip.hidden = true; highlight(-1); if (!frame) frame = requestAnimationFrame(draw); }

  function show(index, point) {
    const row = index >= 0 ? groups[index] : null;
    if (!row) { tooltip.hidden = true; highlight(-1); return; }
    highlight(index);
    const diffPct = periodAvg > 0 && row.weight > 0 ? (row.weight - periodAvg) / periodAvg * 100 : null;
    const diffHtml = diffPct !== null
      ? `<div class="tt-delta ${diffPct >= 0 ? 'up' : 'down'}">${diffPct >= 0 ? '+' : ''}${fmt(diffPct, 1)}% เทียบเฉลี่ย</div>`
      : '';
    tooltip.innerHTML = `${diffHtml}<strong>${esc(label(row.start))}${row.end > row.start ? ' – ' + esc(label(row.end)) : ''}</strong>` +
      `<div class="tt-row"><span>น้ำหนัก</span><b>${fmt(row.weight)} ตัน</b></div>` +
      `<div class="tt-row"><span>จำนวนบิล</span><b>${fmt(row.count, 0)} บิล</b></div>`;
    tooltip.hidden = false;
    tooltip.style.left = Math.max(8, Math.min(point.x + 14, innerWidth - tooltip.offsetWidth - 8)) + 'px';
    tooltip.style.top = Math.max(8, point.y - tooltip.offsetHeight - 14) + 'px';
  }

  function bind() {
    svg.addEventListener('pointermove', e => {
      if (e.pointerType !== 'mouse') return;
      const bar = e.target.closest('[data-index]');
      show(bar ? Number(bar.dataset.index) : -1, { x: e.clientX, y: e.clientY });
    });
    svg.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') show(-1); });
    svg.addEventListener('pointerdown', e => { touchStart = { x: e.clientX, y: e.clientY }; });
    svg.addEventListener('pointerup', e => {
      if (e.pointerType !== 'mouse' && touchStart && Math.hypot(e.clientX - touchStart.x, e.clientY - touchStart.y) < 8) {
        const bar = e.target.closest('[data-index]');
        show(bar ? Number(bar.dataset.index) : -1, { x: e.clientX, y: e.clientY });
      }
      touchStart = null;
    });
    svg.addEventListener('focusin', e => {
      const bar = e.target.closest('[data-index]');
      if (!bar) return;
      const rect = bar.getBoundingClientRect();
      show(Number(bar.dataset.index), { x: rect.left + rect.width / 2, y: rect.top + 16 });
    });
    svg.addEventListener('focusout', () => show(-1));
  }

  $(ids.range).addEventListener('change', () => { model.select($(ids.range).value); schedule(); });
  new ResizeObserver(schedule).observe(area);
  return {
    update: rows => { model.today = trendToday(); model.update(rows); draw(); },
    clear: () => { model.update([]); draw(); },
    redraw: () => schedule()
  };
}

if (typeof document !== 'undefined') {
  const dash = mountTrend({ area: 'dash-trend', period: 'dash-period', summary: 'trend-view-summary', range: 'trend-range' });
  window.updateTrend = dash.update;
  window.clearTrend = dash.clear;
  const office = mountTrend({ area: 'office-trend', period: 'office-period', summary: 'office-trend-summary', range: 'office-trend-range' });
  window.updateOfficeTrend = office.update;
  window.redrawTrends = () => { dash.redraw(); office.redraw(); };
}
