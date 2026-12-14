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
    this.view.ySpan = Math.max(1, ...this.groups(maxBars).map(r => r.weight)) * 1.15;
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { TrendModel, trendDay, trendIso, trendMonthStart };

function mountTrend(ids) {
  const model = new TrendModel(), area = $(ids.area), tooltip = $('chart-tooltip');
  let svg, plot, groups = [], frame = 0, touchStart, activeIdx = -1;
  const label = day => new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'short', year: '2-digit', timeZone: 'UTC' }).format(new Date(Math.round(day) * TREND_DAY));

  function highlight(index) {
    if (!svg || activeIdx === index) return;
    if (activeIdx >= 0) svg.querySelector(`.trend-bar[data-bar="${activeIdx}"]`)?.classList.remove('active');
    activeIdx = index;
    if (activeIdx >= 0) svg.querySelector(`.trend-bar[data-bar="${activeIdx}"]`)?.classList.add('active');
  }

  function draw() {
    frame = 0;
    activeIdx = -1;
    const width = Math.max(280, area.clientWidth);
    const height = width < 460 ? 235 : 290;
    plot = { width, height, left: 58, top: 20, w: width - 74, h: height - 56 };
    const maxBars = Math.max(35, Math.min(160, Math.floor(plot.w / 5)));
    model.fit(maxBars);
    groups = model.groups(maxBars);

    if (!svg || !area.contains(svg)) {
      area.innerHTML = '<svg class="static-trend" role="img" aria-label="น้ำหนักรับอ้อยตามวันที่บิล แตะหรือวางเมาส์บนแท่งเพื่อดูรายละเอียด"></svg>';
      svg = area.querySelector('svg');
      bind();
    }

    const v = model.view;
    const x = day => plot.left + (day - v.x0) / v.xSpan * plot.w;
    const y = value => plot.top + plot.h - value / v.ySpan * plot.h;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.style.height = height + 'px';

    let content = `<rect x="${plot.left}" y="${plot.top}" width="${plot.w}" height="${plot.h}" fill="#fafcfa" rx="4"/>`;
    for (let i = 0; i <= 4; i++) {
      const value = v.ySpan * i / 4, Y = y(value);
      content += `<line x1="${plot.left}" x2="${plot.left + plot.w}" y1="${Y}" y2="${Y}" stroke="#e6ede7"/>` +
        `<text x="${plot.left - 8}" y="${Y + 4}" text-anchor="end" class="axis-label">${esc(fmt(value, Math.abs(value) < 10 ? 1 : 0))}</text>`;
    }

    const first = Math.ceil(v.x0), last = Math.floor(v.x0 + v.xSpan);
    const ticks = Math.min(Math.max(1, last - first), Math.max(2, Math.floor(plot.w / 100)));
    const tickDays = first === last ? [first] : Array.from({ length: ticks + 1 }, (_, i) => first + (last - first) * i / ticks);
    for (let i = 0; i < tickDays.length; i++) {
      const day = tickDays[i], X = x(day);
      content += `<text x="${X}" y="${height - 12}" text-anchor="${i === 0 ? 'start' : i === ticks ? 'end' : 'middle'}" class="axis-label">${esc(label(day))}</text>`;
    }

    const totalWeight = groups.reduce((s, r) => s + r.weight, 0);
    const totalCount = groups.reduce((s, r) => s + r.count, 0);
    const activeBins = groups.filter(r => r.count > 0).length;

    groups.forEach((row, index) => {
      const left = x(row.start - 0.36), right = x(row.end + 0.36);
      const barW = Math.max(2, right - left);
      const barH = row.weight > 0 ? Math.max(2, plot.top + plot.h - y(row.weight)) : 0;
      const barY = plot.top + plot.h - barH;
      if (barH > 0) content += `<rect class="trend-bar" data-bar="${index}" x="${left}" y="${barY}" width="${barW}" height="${barH}" rx="2"/>`;
      // Full-height transparent hit target makes tiny/zero bars easy to hover or tap on mobile.
      const hitLeft = x(row.start - 0.5), hitW = Math.max(4, x(row.end + 0.5) - hitLeft);
      content += `<rect class="trend-hit" tabindex="0" data-index="${index}" aria-label="${esc(label(row.start))} น้ำหนัก ${esc(fmt(row.weight))} ตัน จำนวน ${esc(fmt(row.count, 0))} บิล" x="${hitLeft}" y="${plot.top}" width="${hitW}" height="${plot.h}"/>`;
    });

    if (totalWeight > 0 && activeBins > 1) {
      const avg = totalWeight / activeBins, avgY = y(avg);
      content += `<line x1="${plot.left}" x2="${plot.left + plot.w}" y1="${avgY}" y2="${avgY}" class="trend-avg-line"/>` +
        `<text x="${plot.left + plot.w - 4}" y="${Math.max(plot.top + 12, avgY - 4)}" text-anchor="end" class="trend-avg-label">เฉลี่ย ${esc(fmt(avg, 1))} ตัน</text>`;
    }

    if (!totalCount) content += `<text x="${plot.left + plot.w / 2}" y="${plot.top + plot.h / 2}" text-anchor="middle" class="trend-empty-label">ไม่มีบิลในช่วงเวลานี้</text>`;
    content += `<text x="${plot.left}" y="12" class="axis-label">น้ำหนัก (ตัน)</text>`;
    svg.innerHTML = content;

    const range = model.presetBounds();
    $(ids.period).textContent = label(range.start) + ' – ' + label(range.end);
    $(ids.summary).textContent = `${label(range.start)} – ${label(range.end)} • ${fmt(totalWeight)} ตัน • ${fmt(totalCount, 0)} บิล${groups.some(r => r.end > r.start) ? ' • รวมหลายวันต่อแท่ง' : ''}`;
  }

  function schedule() { tooltip.hidden = true; highlight(-1); if (!frame) frame = requestAnimationFrame(draw); }

  function show(index, point) {
    const row = index >= 0 ? groups[index] : null;
    if (!row) { tooltip.hidden = true; highlight(-1); return; }
    highlight(index);
    tooltip.innerHTML = `<strong>${esc(label(row.start))}${row.end > row.start ? ' – ' + esc(label(row.end)) : ''}</strong>` +
      `<span>น้ำหนัก ${fmt(row.weight)} ตัน</span><span>จำนวน ${fmt(row.count, 0)} บิล</span>`;
    tooltip.hidden = false;
    tooltip.style.left = Math.max(8, Math.min(point.x + 12, innerWidth - tooltip.offsetWidth - 8)) + 'px';
    tooltip.style.top = Math.max(8, point.y - tooltip.offsetHeight - 12) + 'px';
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
  return { update: rows => { model.today = trendToday(); model.update(rows); draw(); }, clear: () => { model.update([]); draw(); } };
}

if (typeof document !== 'undefined') {
  const dash = mountTrend({ area: 'dash-trend', period: 'dash-period', summary: 'trend-view-summary', range: 'trend-range' });
  window.updateTrend = dash.update;
  window.clearTrend = dash.clear;
  const office = mountTrend({ area: 'office-trend', period: 'office-period', summary: 'office-trend-summary', range: 'office-trend-range' });
  window.updateOfficeTrend = office.update;
}
