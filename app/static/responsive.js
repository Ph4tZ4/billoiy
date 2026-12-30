/* Navigation drawer, accent theme switcher, greeting, and responsive table labels */
let lastDrawerTrigger = null;

function openNavigation(trigger = $('menu-toggle')) {
  lastDrawerTrigger = trigger;
  document.body.classList.add('menu-open');
  $('nav-backdrop').hidden = false;
  $('menu-toggle')?.setAttribute('aria-expanded', 'true');
  syncNavigationAccessibility();
  ($('station-search') || $('menu-close'))?.focus();
}

function closeNavigation(restoreFocus = false) {
  const wasOpen = document.body.classList.contains('menu-open');
  document.body.classList.remove('menu-open');
  $('nav-backdrop').hidden = true;
  $('menu-toggle')?.setAttribute('aria-expanded', 'false');
  syncNavigationAccessibility();
  if (restoreFocus && wasOpen) (lastDrawerTrigger || $('menu-toggle'))?.focus();
}

$('menu-toggle').onclick = () => {
  if (document.body.classList.contains('menu-open')) closeNavigation(true);
  else openNavigation($('menu-toggle'));
};

const entriesStationPick = $('entries-station-pick');
if (entriesStationPick) entriesStationPick.onclick = () => openNavigation(entriesStationPick);

const drawerAllBtn = $('drawer-all-stations');
if (drawerAllBtn) {
  drawerAllBtn.onclick = () => {
    closeNavigation(false);
    selectStation('').catch(e => message(e.message, true));
  };
}

$('menu-close').onclick = () => closeNavigation(true);
$('nav-backdrop').onclick = () => closeNavigation(true);
$('sidebar').addEventListener('click', e => { if (e.target.closest('.nav,[data-station]')) closeNavigation(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeNavigation(true); });

// Header bell & Dashboard Bento arrow shortcuts
const headerAlertsBtn = $('header-alerts-btn');
if (headerAlertsBtn) {
  headerAlertsBtn.onclick = () => {
    if (viewOnly) return;
    $('operations-open')?.click();
  };
}
const dashToOps = $('dash-to-ops');
if (dashToOps) dashToOps.onclick = () => { if (!viewOnly) $('operations-open')?.click(); };
const dashToEntries = $('dash-to-entries');
if (dashToEntries) dashToEntries.onclick = () => $('all-stations')?.click();

// Time-aware Thai greeting on Dashboard hero
function updateDashGreeting() {
  const el = $('dash-greeting');
  if (!el) return;
  const h = new Date().getHours();
  const greet = h < 12 ? 'สวัสดีตอนเช้า' : h < 17 ? 'สวัสดีตอนบ่าย' : 'สวัสดีตอนเย็น';
  el.textContent = `${greet}, BillOiy`;
}
updateDashGreeting();

// Click on native <dialog> backdrop dismisses non-busy dialogs.
document.querySelectorAll('dialog').forEach(dialog => {
  dialog.addEventListener('click', e => {
    if (e.target !== dialog) return;
    if (dialog.id === 'import-dialog' && importBusy) return;
    if (dialog.id === 'confirm-dialog') { $('confirm-cancel').click(); return; }
    dialog.close();
  });
});

function labelTableRows() {
  document.querySelectorAll('.table-wrap table').forEach(table => {
    const headings = [...table.querySelectorAll('thead th')].map(th => th.textContent.trim());
    table.querySelectorAll('tbody tr').forEach(row => {
      [...row.cells].forEach((cell, i) => {
        if (cell.colSpan === 1) cell.dataset.label = headings[i] || 'จัดการรายการ';
      });
    });
  });
}

for (const id of ['rows', 'issues-rows', 'dash-station-rows', 'office-station-rows', 'office-rows']) {
  const el = $(id);
  if (el) new MutationObserver(labelTableRows).observe(el, { childList: true });
}
labelTableRows();

document.addEventListener('pointerdown', e => {
  if (!e.target.closest('#dash-trend') && !e.target.closest('#office-trend')) $('chart-tooltip').hidden = true;
});

function syncNavigationAccessibility() {
  const hidden = !document.body.classList.contains('menu-open');
  $('sidebar').inert = hidden;
  $('sidebar').setAttribute('aria-hidden', String(hidden));
}
new MutationObserver(syncNavigationAccessibility).observe(document.body, { attributes: true, attributeFilter: ['class'] });
syncNavigationAccessibility();

setInterval(() => {
  if (document.visibilityState === 'visible' && !document.querySelector('dialog[open]')) {
    if (currentView === 'dashboard') loadDashboard();
    else if (currentView === 'office') loadOffice();
    else if (currentView === 'entries') refresh().catch(e => message(e.message, true));
  }
}, 20000);
