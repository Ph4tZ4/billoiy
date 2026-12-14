function closeNavigation(restoreFocus = false) {
  const wasOpen = document.body.classList.contains('menu-open');
  document.body.classList.remove('menu-open');
  $('nav-backdrop').hidden = true;
  $('menu-toggle').setAttribute('aria-expanded', 'false');
  if (restoreFocus && wasOpen) $('menu-toggle').focus();
}

$('menu-toggle').onclick = () => {
  const open = !document.body.classList.contains('menu-open');
  document.body.classList.toggle('menu-open', open);
  $('nav-backdrop').hidden = !open;
  $('menu-toggle').setAttribute('aria-expanded', String(open));
  if (open) $('menu-close').focus();
};

$('menu-close').onclick = () => closeNavigation(true);
$('nav-backdrop').onclick = () => closeNavigation(true);
$('sidebar').addEventListener('click', e => { if (e.target.closest('.nav,[data-station]')) closeNavigation(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeNavigation(true); });
window.matchMedia('(min-width: 1025px)').addEventListener('change', e => { if (e.matches) closeNavigation(false); });

// Desktop collapsible sidebar persisted across reloads.
const collapseBtn = $('sidebar-collapse');
function applySidebarCollapse(collapsed) {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
  collapseBtn?.setAttribute('aria-expanded', String(!collapsed));
}
try {
  if (localStorage.getItem('cane-sidebar-collapsed') === '1') applySidebarCollapse(true);
} catch {}
if (collapseBtn) {
  collapseBtn.onclick = () => {
    const next = !document.body.classList.contains('sidebar-collapsed');
    applySidebarCollapse(next);
    try { localStorage.setItem('cane-sidebar-collapsed', next ? '1' : '0'); } catch {}
  };
}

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

for (const id of ['rows', 'issues-rows', 'dash-station-rows']) {
  new MutationObserver(labelTableRows).observe($(id), { childList: true });
}
labelTableRows();

document.addEventListener('pointerdown', e => { if (!e.target.closest('#dash-trend')) $('chart-tooltip').hidden = true; });

const navigationMedia = window.matchMedia('(max-width:1024px)');
function syncNavigationAccessibility() {
  const hidden = navigationMedia.matches && !document.body.classList.contains('menu-open');
  $('sidebar').inert = hidden;
  $('sidebar').setAttribute('aria-hidden', String(hidden));
}
new MutationObserver(syncNavigationAccessibility).observe(document.body, { attributes: true, attributeFilter: ['class'] });
navigationMedia.addEventListener('change', syncNavigationAccessibility);
syncNavigationAccessibility();

setInterval(() => {
  if (document.visibilityState === 'visible' && !document.querySelector('dialog[open]')) {
    if (currentView === 'dashboard') loadDashboard();
    else if (currentView === 'office') loadOffice();
    else if (currentView === 'entries') refresh().catch(e => message(e.message, true));
  }
}, 20000);
