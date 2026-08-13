const $ = (id) => document.getElementById(id);
const DASHBOARD_UI_VERSION = 'v16';
console.info(`[MasterWal] dashboard UI ${DASHBOARD_UI_VERSION}`);

const logView = $('logView');
const rawConsole = $('rawConsoleLog');
const botBadge = $('botBadge');
const startBtn = $('startBtn');
const stopBtn = $('stopBtn');
const productForm = $('productForm');
const botForm = $('botForm');
const profileForm = $('profileForm');
const skuRows = $('skuRows');

/* ================================================================
   Fixed preset item list — baked in, never changes, independent of
   what's saved in .env. "Load Preset Items" asks for confirmation then
   REPLACES the current list so anyone can seed the bot in one click.
   To extend: just add { sku, label } entries below.
   ================================================================ */
const PRESET_ITEMS = [
  { sku: '15718673510', label: 'Destined Rivals Elite Trainer Box' },
  { sku: '18728422476', label: 'Ascended Heroes Booster Bundle' },
  { sku: '18710966734', label: 'Ascended Heroes Elite Trainer Box' },
  { sku: '19012610850', label: 'Ascended Heroes First Partners Deluxe Pin Collection' },
  { sku: '19620004893', label: 'Ascended Heroes Mega ex Box' },
  { sku: '19009204107', label: 'Ascended Heroes Premium Poster Collection' },
  { sku: '16454374284', label: 'Black Bolt Binder Collection Box' },
  { sku: '16484003729', label: 'Black Bolt Booster Bundle' },
  { sku: '16498668973', label: 'Black Bolt Elite Trainer Box' },
  { sku: '17823811037', label: 'Charizard Ultra-Premium Collection' },
  { sku: '16019713971', label: 'Destined Rivals Booster Box' },
  { sku: '19965460207', label: 'Destined Rivals Booster Bundle' },
  { sku: '19283656289', label: 'First Partner Illustration Collection Series 1' },
  { sku: '19952559023', label: 'First Partner Illustration Collection Series 2' },
  { sku: '5226743077', label: 'Paldean Fates Booster Bundle' },
  { sku: '5373841564', label: 'Paldean Fates Booster Bundle Box' },
  { sku: '5265533505', label: 'Paldean Fates Tech Sticker Collection' },
  { sku: '17785924366', label: 'Phantasmal Flames Booster Bundle' },
  { sku: '17780209250', label: 'Phantasmal Flames Elite Trainer Box' },
  { sku: '20243261734', label: 'Pitch Black Booster Bundle' },
  { sku: '20161351456', label: 'Pitch Black Elite Trainer Box' },
  { sku: '15494520186', label: 'Prismatic Evolutions Booster Bundle' },
  { sku: '13816151308', label: 'Prismatic Evolutions Elite Trainer Box' },
  { sku: '16516160046', label: 'White Flare Binder Collection Box' },
  { sku: '16516160047', label: 'White Flare Booster Bundle' },
  { sku: '16446322202', label: 'White Flare Elite Trainer Box' },
];

let productDirty = false;
let botDirty = false;
let profileDirty = false;
let saveInFlight = false;
let lastSettings = {};

/* ================================================================
   Sidebar navigation
   ================================================================ */

const PAGE_META = {
  dashboard: { title: 'Dashboard', subtitle: 'Live stock and queue activity' },
  products: { title: 'Monitor Products', subtitle: 'Item SKUs the bot watches' },
  bot: { title: 'Bot Parameters', subtitle: 'Monitor speed, queue, schedule, proxies' },
  profile: { title: 'Account & Session', subtitle: 'Walmart sign-in for queue joins' },
  console: { title: 'Live Console', subtitle: 'Full stock and queue event stream' },
};

function showPage(page) {
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.classList.toggle('active', btn.dataset.page === page);
  }
  for (const sec of document.querySelectorAll('.page')) {
    sec.classList.toggle('active', sec.id === `page-${page}`);
  }
  const meta = PAGE_META[page] || PAGE_META.dashboard;
  if ($('pageTitle')) $('pageTitle').textContent = meta.title;
  if ($('pageSubtitle')) $('pageSubtitle').textContent = meta.subtitle;
}

for (const btn of document.querySelectorAll('.nav-item')) {
  btn.addEventListener('click', () => showPage(btn.dataset.page));
}

/* ================================================================
   Dirty tracking
   ================================================================ */

productForm.addEventListener('input', () => { productDirty = true; if ($('productSaveMsg')) $('productSaveMsg').textContent = ''; });
productForm.addEventListener('change', () => { productDirty = true; });
botForm.addEventListener('input', () => { botDirty = true; if ($('botSaveMsg')) $('botSaveMsg').textContent = ''; });
botForm.addEventListener('change', () => { botDirty = true; });
profileForm.addEventListener('input', () => { profileDirty = true; if ($('profileSaveMsg')) $('profileSaveMsg').textContent = ''; });

function isEditing(form) {
  return form.contains(document.activeElement);
}

/* ================================================================
   Log
   ================================================================ */

// Classify a log line into a filter bucket. Backend levels are info/warn/error;
// we promote stock/drop lines to "ok" so the Stock Hits filter is meaningful.
function classifyLog(entry) {
  const level = entry.level || 'info';
  const msg = String(entry.message || '');
  if (level === 'error') return 'error';
  if (/in stock|drop signal|walmart live|stock hit|queue successful|joined queue/i.test(msg)) return 'ok';
  if (level === 'warn') return 'warn';
  if (/queue|getting ready|waiting room/i.test(msg)) return 'warn';
  return 'info';
}

function appendLog(entry) {
  const cls = classifyLog(entry);
  const time = new Date(entry.timestamp).toLocaleTimeString();
  const text = `[${time}] ${entry.message}`;

  const line = document.createElement('div');
  line.className = `log-line ${cls}`;
  line.textContent = text;
  logView.appendChild(line);
  logView.scrollTop = logView.scrollHeight;

  if (rawConsole) {
    const raw = document.createElement('div');
    raw.className = `log-line ${cls}`;
    raw.textContent = text;
    rawConsole.appendChild(raw);
    const autoScroll = $('consoleAutoScroll') ? $('consoleAutoScroll').checked : true;
    if (autoScroll) rawConsole.scrollTop = rawConsole.scrollHeight;
  }
}

/* ================================================================
   Bot state badge + tab title
   ================================================================ */

function setBadge(state) {
  if (botBadge) {
    botBadge.className = `status-badge badge-${state}`;
    const label = state === 'running' ? 'Monitoring'
      : state === 'starting' ? 'Starting…'
      : state === 'stopping' ? 'Stopping…'
      : state === 'error' ? 'Error'
      : 'Stopped';
    botBadge.innerHTML = `<span class="badge-dot"></span> ${label}`;
  }
  if (startBtn) startBtn.disabled = state === 'running' || state === 'starting';
  if (stopBtn) stopBtn.disabled = state === 'stopped' || state === 'stopping';

  const hb = $('header-bot-status');
  if (hb) {
    if (state === 'running') { hb.textContent = 'Active'; hb.className = 'header-widget-value text-emerald-600'; }
    else if (state === 'starting' || state === 'stopping') { hb.textContent = state === 'starting' ? 'Starting' : 'Stopping'; hb.className = 'header-widget-value text-amber-600'; }
    else if (state === 'error') { hb.textContent = 'Error'; hb.className = 'header-widget-value text-red-600'; }
    else { hb.textContent = 'Stopped'; hb.className = 'header-widget-value text-slate-500'; }
  }

  setTabTitle(state);
}

function setTabTitle(state) {
  if (state === 'running') document.title = '\u25CF MasterWal \u2014 running';
  else if (state === 'starting') document.title = 'MasterWal \u2014 starting\u2026';
  else if (state === 'stopping') document.title = 'MasterWal \u2014 stopping\u2026';
  else document.title = 'MasterWal';
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return email || '';
  const [local, domain] = email.split('@');
  const masked = local.length <= 2 ? `${local[0]}***` : `${local.slice(0, 2)}***`;
  return `${masked}@${domain}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ================================================================
   Product (SKU) rows — no QTY column
   ================================================================ */

function createSkuRow(sku = '', label = '', enabled = true) {
  const row = document.createElement('div');
  row.className = `sku-row-card${enabled ? '' : ' sku-disabled'}`;

  row.innerHTML = `
    <div>
      <label class="custom-checkbox-row" title="Watch this item">
        <input type="checkbox" class="sku-toggle-enabled" ${enabled ? 'checked' : ''} />
        <span class="checkbox-box"></span>
        <span class="sku-toggle-text">${enabled ? 'ON' : 'OFF'}</span>
      </label>
    </div>
    <div>
      <input type="text" class="form-input font-mono text-xs sku-input-sku" inputmode="numeric" placeholder="19620004893" />
    </div>
    <div>
      <input type="text" class="form-input text-xs sku-input-desc" placeholder="Description (optional)" />
    </div>
    <div class="flex items-center justify-end">
      <button type="button" class="btn-ghost-sm sku-remove-btn" title="Remove item" aria-label="Remove item">
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
      </button>
    </div>
  `;

  const toggleInput = row.querySelector('.sku-toggle-enabled');
  const toggleText = row.querySelector('.sku-toggle-text');
  toggleInput.addEventListener('change', () => {
    row.classList.toggle('sku-disabled', !toggleInput.checked);
    toggleText.textContent = toggleInput.checked ? 'ON' : 'OFF';
    productDirty = true;
    updateToggleAllLabel();
  });

  row.querySelector('.sku-input-sku').value = sku;
  row.querySelector('.sku-input-desc').value = label;

  row.querySelector('.sku-remove-btn').addEventListener('click', () => {
    row.remove();
    if (!skuRows.children.length) skuRows.appendChild(createSkuRow());
    productDirty = true;
    updateToggleAllLabel();
  });

  return row;
}

function fillSkuRows(itemIds, labels = {}, disabled = []) {
  skuRows.innerHTML = '';
  const disabledSet = new Set((disabled || []).map(String));
  const list = (itemIds && itemIds.length) ? itemIds : [''];
  for (const t of list) {
    const key = String(t);
    skuRows.appendChild(createSkuRow(key, labels?.[key] || '', !disabledSet.has(key)));
  }
  updateToggleAllLabel();
}

function countEnabledRows() {
  // Only count rows that have a real SKU typed in AND are toggled ON.
  return [...skuRows.querySelectorAll('.sku-row-card')].filter((row) => {
    const sku = row.querySelector('.sku-input-sku')?.value.trim();
    const on = row.querySelector('.sku-toggle-enabled')?.checked;
    return !!sku && !!on;
  }).length;
}

// Keep the sidebar + header "Monitored SKUs" counters live as rows are
// added, removed, or toggled — not just on the 2s status refresh.
function updateSkuCounts() {
  const n = countEnabledRows();
  if ($('header-skus-count')) $('header-skus-count').textContent = String(n);
  if ($('sidebar-sku-count')) $('sidebar-sku-count').textContent = String(n);
}

function updateToggleAllLabel() {
  updateSkuCounts();
  const btn = $('toggleAllSkusBtn');
  if (!btn) return;
  const inputs = [...skuRows.querySelectorAll('.sku-toggle-enabled')];
  const anyOn = inputs.some((i) => i.checked);
  btn.textContent = anyOn ? 'Turn All Off' : 'Turn All On';
}

function collectProducts() {
  const itemIds = [];
  const itemLabels = {};
  const itemDisabled = [];
  const seen = new Set();
  for (const row of skuRows.querySelectorAll('.sku-row-card')) {
    const sku = row.querySelector('.sku-input-sku').value.trim();
    if (!sku || seen.has(sku)) continue;
    seen.add(sku);
    itemIds.push(sku);
    const label = row.querySelector('.sku-input-desc').value.trim();
    if (label) itemLabels[sku] = label;
    const enabled = row.querySelector('.sku-toggle-enabled').checked;
    if (!enabled) itemDisabled.push(sku);
  }
  return { itemIds, itemLabels, itemDisabled };
}

$('addSkuBtn').addEventListener('click', () => {
  const row = createSkuRow();
  skuRows.appendChild(row);
  row.querySelector('.sku-input-sku').focus();
  productDirty = true;
  updateToggleAllLabel();
});

$('toggleAllSkusBtn').addEventListener('click', async () => {
  const inputs = [...skuRows.querySelectorAll('.sku-toggle-enabled')];
  if (!inputs.length) return;
  const target = !inputs.some((i) => i.checked);
  for (const input of inputs) {
    input.checked = target;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  productDirty = true;
  updateToggleAllLabel();
  await saveSettings($('productSaveMsg'));
});

/* ================================================================
   Load Preset Items = the fixed, baked-in PRESET_ITEMS list.
   Asks for confirmation first because it REPLACES the current list.
   ================================================================ */

function loadPresetItems(msgEl) {
  const currentCount = [...skuRows.querySelectorAll('.sku-input-sku')]
    .map((i) => i.value.trim())
    .filter(Boolean).length;

  const ok = window.confirm(
    `Load ${PRESET_ITEMS.length} preset items?\n\n` +
    `This will REPLACE your current ${currentCount} item(s). ` +
    `Click Save afterward to apply it.`
  );
  if (!ok) {
    if (msgEl) { msgEl.className = 'save-toast-msg'; msgEl.textContent = 'Preset load cancelled — nothing changed.'; }
    return;
  }

  // Replace the whole list with the fixed preset.
  fillSkuRows(
    PRESET_ITEMS.map((i) => i.sku),
    Object.fromEntries(PRESET_ITEMS.map((i) => [i.sku, i.label || ''])),
    []
  );
  productDirty = true;
  updateToggleAllLabel();
  if (msgEl) {
    msgEl.className = 'save-toast-msg';
    msgEl.textContent = `Loaded ${PRESET_ITEMS.length} preset item(s) — review and Save.`;
  }
}

$('loadPresetItemsBtn').addEventListener('click', () => loadPresetItems($('productSaveMsg')));

/* ================================================================
   Import / Export SKUs
   ================================================================ */

$('exportSkusBtn').addEventListener('click', () => {
  const { itemIds, itemLabels, itemDisabled } = collectProducts();
  const disabledSet = new Set(itemDisabled.map(String));
  const lines = ['SKU,Description,Enabled'];
  for (const sku of itemIds) {
    const label = (itemLabels[sku] || '').replace(/"/g, '""');
    const cell = /[",]/.test(label) ? `"${label}"` : label;
    lines.push(`${sku},${cell},${disabledSet.has(sku) ? 'off' : 'on'}`);
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `masterwal-skus-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

$('importSkusBtn').addEventListener('click', () => $('importSkusFile').click());

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

function parseImport(text) {
  const trimmed = text.trim();
  const items = [];
  const seen = new Set();
  const push = (sku, label, enabled) => {
    const id = String(sku || '').replace(/[^0-9]/g, '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    items.push({ sku: id, label: label || '', enabled: enabled !== false });
  };

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed);
      const arr = Array.isArray(data) ? data : (data.items || data.itemIds || []);
      for (const entry of arr) {
        if (typeof entry === 'string' || typeof entry === 'number') push(entry, '', true);
        else push(entry.sku || entry.itemId || entry.id, entry.description || entry.label || entry.name, entry.enabled);
      }
      if (items.length) return items;
    } catch {
      // fall through to line parsing
    }
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const cells = parseCsvLine(line);
    const first = (cells[0] || '').toLowerCase();
    if (first === 'sku' || first === 'tcin' || first === 'item' || first === 'itemid') continue;
    const enabledCell = (cells[2] || '').toLowerCase();
    const enabled = !(enabledCell === 'off' || enabledCell === 'false' || enabledCell === 'no' || enabledCell === '0');
    push(cells[0], cells[1] || '', enabled);
  }
  return items;
}

$('importSkusFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  const items = parseImport(text);
  e.target.value = '';
  const msg = $('productSaveMsg');
  if (!items.length) {
    msg.className = 'save-toast-msg error';
    msg.textContent = 'No valid SKUs found in that file.';
    return;
  }
  fillSkuRows(items.map((i) => i.sku), Object.fromEntries(items.map((i) => [i.sku, i.label])), items.filter((i) => !i.enabled).map((i) => i.sku));
  productDirty = true;
  msg.className = 'save-toast-msg';
  msg.textContent = `Imported ${items.length} item(s) — review and Save.`;
});

/* ================================================================
   Fill settings into forms
   ================================================================ */

function fillProductSettings(settings) {
  fillSkuRows(settings.itemIds || [], settings.itemLabels || {}, settings.itemDisabled || []);
}

function fillBotSettings(settings) {
  if ($('autoOpenQueueInput')) $('autoOpenQueueInput').checked = settings.autoOpenQueue !== false;
  if ($('pollInput')) $('pollInput').value = settings.pollInterval || 2000;
  if ($('fastPollInput')) $('fastPollInput').value = settings.fastPollIntervalMs || 500;
  if ($('fastPollDurationInput')) $('fastPollDurationInput').value = settings.fastPollDurationMin || 10;
  if ($('scheduleEnabledInput')) $('scheduleEnabledInput').checked = !!settings.scheduleEnabled;
  if ($('scheduleStartInput')) $('scheduleStartInput').value = settings.scheduleStart || '03:00';
  if ($('scheduleEndInput')) $('scheduleEndInput').value = settings.scheduleEnd || '05:00';
  if ($('proxiesInput')) $('proxiesInput').value = (settings.monitorProxies || []).join('\n');
  if ($('fallbackProxyInput')) $('fallbackProxyInput').value = settings.fallbackProxy || '';
}

function fillProfile(profile) {
  if ($('profileEmailInput')) $('profileEmailInput').value = profile.walmartEmail || '';
  if ($('profilePasswordInput')) $('profilePasswordInput').value = '';
  if ($('passwordHint')) $('passwordHint').textContent = profile.hasPassword ? 'Password saved — leave blank to keep it' : 'Password required before starting bot';
}

/* ================================================================
   Header widgets + sidebar counts
   ================================================================ */

function renderHeaderWidgets(bot, settings) {
  const running = bot.state === 'running';
  const runtime = bot.runtime || {};

  // Count from the live editor rows so add/delete/toggle reflect immediately.
  const enabledCount = countEnabledRows();
  updateSkuCounts();

  const speed = runtime.fastPollActive ? (runtime.currentPollIntervalMs || settings.fastPollIntervalMs || 500) : (settings.pollInterval || 2000);
  const checksPerMin = running && enabledCount ? Math.round((60000 / speed) * enabledCount) : 0;
  if ($('header-checks-pm')) $('header-checks-pm').textContent = `${checksPerMin}`;

  const queuesJoined = (runtime.watchlistStatus || []).filter((r) => r.phase === 'in_line').length;
  if ($('header-queues-joined')) $('header-queues-joined').textContent = String(queuesJoined);

  const proxyCount = (runtime.watcherProxies && runtime.watcherProxies.length)
    ? runtime.watcherProxies.length
    : (settings.monitorProxies || []).length;
  if ($('header-proxies-count')) {
    if (runtime.monitorBlind) {
      $('header-proxies-count').textContent = 'Monitor blind';
    } else {
      $('header-proxies-count').textContent = proxyCount ? `${proxyCount} Prox${proxyCount === 1 ? 'y' : 'ies'}` : 'Direct IP';
    }
  }

  // Account widget
  const ha = $('header-account-status');
  const loggedIn = running && runtime.loggedIn;
  if (ha) {
    if (loggedIn) { ha.textContent = 'Signed in'; ha.className = 'header-widget-value text-emerald-600'; }
    else if (settings.walmartEmail && settings.hasPassword) { ha.textContent = 'Saved'; ha.className = 'header-widget-value text-slate-900'; }
    else { ha.textContent = 'Not set'; ha.className = 'header-widget-value text-amber-600'; }
  }

  const authDot = $('sidebar-auth-dot');
  if (authDot) authDot.className = (loggedIn || (settings.walmartEmail && settings.hasPassword)) ? 'auth-dot auth-ok' : 'auth-dot';

  // Profile-page session checks
  const tag = $('sessionStatusTag');
  const cookie = $('check-cookie-status');
  const loginDot = $('check-login-dot');
  if (tag) {
    if (loggedIn) { tag.textContent = 'Verified'; tag.className = 'text-[10px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700'; }
    else if (settings.walmartEmail && settings.hasPassword) { tag.textContent = 'Saved'; tag.className = 'text-[10px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-700'; }
    else { tag.textContent = 'Unverified'; tag.className = 'text-[10px] font-bold uppercase px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-700'; }
  }
  if (cookie) {
    cookie.textContent = loggedIn ? 'Signed in' : (settings.walmartEmail && settings.hasPassword ? 'Credentials saved' : 'Not set');
    cookie.className = loggedIn ? 'font-semibold text-emerald-600' : 'font-semibold text-slate-500';
  }
  if (loginDot) loginDot.className = `w-2 h-2 rounded-full ${loggedIn ? 'bg-emerald-500' : (settings.walmartEmail && settings.hasPassword ? 'bg-blue-500' : 'bg-slate-300')}`;

  const chromeStatus = $('check-chrome-status');
  const chromeDot = $('check-chrome-dot');
  if (chromeStatus) {
    chromeStatus.textContent = running ? 'Attached' : 'Idle';
    chromeStatus.className = running ? 'font-semibold text-emerald-600' : 'font-semibold text-slate-500';
  }
  if (chromeDot) chromeDot.className = `w-2 h-2 rounded-full ${running ? 'bg-emerald-500' : 'bg-slate-300'}`;
}

/* ================================================================
   Watchlist + status — no QTY column
   ================================================================ */

const PHASE_LABELS = {
  watching: 'Watching',
  walmart_hit: 'Walmart live',
  queue_detected: 'Queue detected',
  getting_ready: 'Getting ready',
  joining: 'Joining queue',
  hold_on: 'Hold on…',
  blank: 'Blank waiting room',
  challenge: 'Press & Hold',
  in_line: 'In line',
  already_in_line: 'In line (page)',
  queue_opened: 'Joining queue',
  soft_blocked: 'Blocked (retrying)',
  skip: '3rd party',
};

function stockLabel(row) {
  if (row.stockReason === 'queue_detected' || row.stockReason === 'queue_redirect') return 'Queue';
  if (row.stockReason === 'already_in_line') return 'In line (page)';
  if (row.stockReason === 'getting_ready') return 'Getting ready';
  if (row.stockReason === 'soft_blocked') return 'Blocked';
  if (row.stockInStock) return 'Walmart live';
  if (row.stockReason === 'third_party_seller') return row.sellerName ? `3rd party (${row.sellerName})` : '3rd party';
  if (row.stockReason === 'pending') return 'Pending';
  return `OOS (${row.stockReason || 'out'})`;
}

function renderWatchlistStatus(bot, settings) {
  const view = $('watchlistView');
  const hint = $('pollModeHint');
  const runtime = bot?.runtime;
  const rows = runtime?.watchlistStatus?.length
    ? runtime.watchlistStatus
    : (settings.itemIds || []).map((itemId) => ({
        itemId,
        label: settings.itemLabels?.[itemId] || '',
        stockInStock: false,
        stockReason: 'pending',
        phase: 'watching',
        name: '',
        price: null,
      }));

  const isLive = bot.state === 'running' || bot.state === 'starting';

  if (!rows.length) {
    view.innerHTML = `
      <div class="empty-state">
        <p class="font-semibold text-slate-700">No items in your watchlist</p>
        <p class="text-xs text-slate-500 mt-1 max-w-sm mx-auto">Add Walmart items in <strong>Monitor Products</strong>, or click below to load the preset item list.</p>
        <button id="dashEmptyPresetBtn" type="button" class="btn-primary-sm mt-3">Load Preset Items</button>
      </div>`;
    const b = $('dashEmptyPresetBtn');
    if (b) b.addEventListener('click', () => { showPage('products'); loadPresetItems($('productSaveMsg')); });
    if (hint) { hint.textContent = ''; hint.classList.remove('fast-active'); }
    return;
  }

  const table = document.createElement('table');
  table.className = 'watch-table';
  table.innerHTML = `
    <thead>
      <tr>
        <th>Item</th>
        <th>Status</th>
        <th>Price</th>
      </tr>
    </thead>
  `;
  const tbody = document.createElement('tbody');

  for (const row of rows) {
    const tr = document.createElement('tr');
    const stockClass = isLive
      ? (row.stockInStock ? 'stock-in' : 'stock-out')
      : 'stock-checking';
    const stockText = isLive ? stockLabel(row) : 'Ready';
    const phaseClass = isLive ? `phase-${row.phase}` : 'phase-watching';
    const phaseText = isLive ? (PHASE_LABELS[row.phase] || row.phase) : 'Saved';
    const displayName = row.name || row.label || '';
    const priceText = row.price != null ? `$${row.price}` : '—';

    tr.innerHTML = `
      <td>
        <span class="watch-tcin">${escapeHtml(String(row.itemId))}</span>
        ${displayName ? `<span class="watch-label">${escapeHtml(displayName)}</span>` : ''}
      </td>
      <td><span class="watch-pill ${stockClass}">${escapeHtml(stockText)}</span> <span class="watch-pill ${phaseClass}">${escapeHtml(phaseText)}</span></td>
      <td>${priceText}</td>
    `;
    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  view.innerHTML = '';
  view.appendChild(table);

  if (!hint) return;
  if (!isLive) {
    hint.textContent = `${rows.length} saved item(s) — Start to monitor`;
    hint.classList.remove('fast-active');
  } else if (runtime?.monitorBlind) {
    hint.textContent = 'Monitor blind — watcher proxies resting. Buyer Chrome stays quiet.';
    hint.classList.add('fast-active');
  } else if (runtime?.fastPollActive) {
    hint.textContent = `Fast poll — every ${runtime.currentPollIntervalMs}ms`;
    hint.classList.add('fast-active');
  } else if (bot.state === 'starting') {
    hint.textContent = 'Starting monitor…';
    hint.classList.remove('fast-active');
  } else {
    hint.textContent = `Polling every ${runtime?.currentPollIntervalMs || settings.pollInterval || 2000}ms`;
    hint.classList.remove('fast-active');
  }
}

function renderProxyStatus(runtime) {
  const el = $('proxyStatus');
  if (!el) return;
  const proxies = runtime?.watcherProxies;
  if (!proxies || !proxies.length) { el.innerHTML = ''; return; }
  el.innerHTML = proxies.map((p) => {
    const cls = p.state === 'resting' ? 'proxy-chip resting' : 'proxy-chip ok';
    const detail = p.state === 'resting' ? 'resting (blocked)' : (p.lastPassBlocked ? `${p.lastPassBlocked} blocked last pass` : 'healthy');
    return `<span class="${cls}" title="${escapeHtml(detail)}">${escapeHtml(p.label)} — ${escapeHtml(detail)}</span>`;
  }).join('');
}

function updateScheduleNote(schedule, botState) {
  const note = $('scheduleStatusNote');
  if (!note) return;
  if (!schedule?.enabled) {
    note.textContent = 'Schedule off — use Start manually anytime.';
    note.classList.remove('schedule-active', 'schedule-paused');
    return;
  }
  note.textContent = schedule.message || '';
  note.classList.toggle('schedule-active', !!schedule.withinWindow && botState === 'running' && !schedule.paused);
  note.classList.toggle('schedule-paused', !!schedule.paused);
}

/* ================================================================
   EST clock
   ================================================================ */

function tickClock() {
  const est = new Date().toLocaleTimeString('en-US', {
    timeZone: 'America/New_York', hour12: true, hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const display = `${est} EST`;
  if ($('topbarClock')) $('topbarClock').textContent = display;
  if ($('scheduleEstClock')) $('scheduleEstClock').textContent = `Live Clock: ${display}`;
}

/* ================================================================
   Log filter tabs
   ================================================================ */

for (const tab of document.querySelectorAll('.log-filter-tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll('.log-filter-tab')) t.classList.remove('active');
    tab.classList.add('active');
    logView.setAttribute('data-filter', tab.dataset.filter || 'all');
    logView.scrollTop = logView.scrollHeight;
  });
}

/* ================================================================
   Status polling
   ================================================================ */

async function refreshStatus() {
  const res = await fetch('/api/status');
  const data = await res.json();
  lastSettings = data.settings;
  setBadge(data.bot.state);
  if (!productDirty && !saveInFlight && !isEditing(productForm)) fillProductSettings(data.settings);
  if (!botDirty && !saveInFlight && !isEditing(botForm)) fillBotSettings(data.settings);
  if (!profileDirty && !isEditing(profileForm) && data.profile) fillProfile(data.profile);
  renderHeaderWidgets(data.bot, data.settings);
  updateScheduleNote(data.schedule, data.bot.state);
  renderWatchlistStatus(data.bot, data.settings);
  renderProxyStatus(data.bot.runtime);
}

async function loadHistory() {
  const res = await fetch('/api/logs');
  const logs = await res.json();
  logView.innerHTML = '';
  if (rawConsole) rawConsole.innerHTML = '';
  logs.forEach(appendLog);
}

function connectLogStream() {
  const source = new EventSource('/api/logs/stream');
  source.onmessage = (event) => appendLog(JSON.parse(event.data));
  source.onerror = () => {
    source.close();
    setTimeout(connectLogStream, 3000);
  };
}

async function loadSettings() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  lastSettings = settings;
  fillProductSettings(settings);
  fillBotSettings(settings);
}

/* ================================================================
   Saving
   ================================================================ */

function collectSettingsBody() {
  const { itemIds, itemLabels, itemDisabled } = collectProducts();
  return {
    itemIds,
    itemLabels,
    itemDisabled,
    autoOpenQueue: $('autoOpenQueueInput').checked,
    pollInterval: parseInt($('pollInput').value, 10) || 2000,
    fastPollIntervalMs: parseInt($('fastPollInput').value, 10) || 500,
    fastPollDurationMin: parseInt($('fastPollDurationInput').value, 10) || 10,
    scheduleEnabled: $('scheduleEnabledInput').checked,
    scheduleStart: $('scheduleStartInput').value || '03:00',
    scheduleEnd: $('scheduleEndInput').value || '05:00',
    scheduleTimezone: 'America/New_York',
    monitorProxies: $('proxiesInput').value,
    fallbackProxy: $('fallbackProxyInput').value.trim(),
  };
}

async function saveSettings(msgEl) {
  const body = collectSettingsBody();
  // Allow saving bot/proxy/schedule settings with zero SKUs — start still
  // requires items, but you can configure proxies first.
  saveInFlight = true;
  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (data.ok) {
      productDirty = false;
      botDirty = false;
      lastSettings = data.settings;
      if (msgEl) {
        msgEl.className = 'save-toast-msg';
        const base = data.reload?.reloaded ? 'Saved — applied to running bot' : 'Saved to .env';
        msgEl.textContent = body.itemIds.length ? base : `${base} (no SKUs yet)`;
      }
      fillProductSettings(data.settings);
      fillBotSettings(data.settings);
      return true;
    }
    if (msgEl) { msgEl.className = 'save-toast-msg error'; msgEl.textContent = data.error || 'Save failed'; }
    return false;
  } finally {
    saveInFlight = false;
  }
}

async function saveProfile(msgEl) {
  const email = $('profileEmailInput').value.trim();
  const password = $('profilePasswordInput').value;
  if (!email) {
    if (msgEl) { msgEl.className = 'save-toast-msg error'; msgEl.textContent = 'Walmart email is required'; }
    return false;
  }
  const res = await fetch('/api/profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ walmartEmail: email, walmartPassword: password }),
  });
  const data = await res.json();
  if (data.ok) {
    profileDirty = false;
    if (msgEl) { msgEl.className = 'save-toast-msg'; msgEl.textContent = 'Account saved to .env'; }
    fillProfile(data.profile);
    $('profilePasswordInput').value = '';
    return true;
  }
  if (msgEl) { msgEl.className = 'save-toast-msg error'; msgEl.textContent = data.error || 'Save failed'; }
  return false;
}

productForm.addEventListener('submit', (e) => { e.preventDefault(); saveSettings($('productSaveMsg')); });
botForm.addEventListener('submit', (e) => { e.preventDefault(); saveSettings($('botSaveMsg')); });
profileForm.addEventListener('submit', (e) => { e.preventDefault(); saveProfile($('profileSaveMsg')); });

/* ================================================================
   Password visibility
   ================================================================ */

const togglePwBtn = $('togglePasswordVisBtn');
if (togglePwBtn) {
  togglePwBtn.addEventListener('click', () => {
    const input = $('profilePasswordInput');
    if (!input) return;
    if (input.type === 'password') { input.type = 'text'; togglePwBtn.textContent = 'Hide'; }
    else { input.type = 'password'; togglePwBtn.textContent = 'Show'; }
  });
}

/* ================================================================
   Verify account (opens Walmart in Chrome)
   ================================================================ */

$('verifyAccountBtn').addEventListener('click', async () => {
  const btn = $('verifyAccountBtn');
  const msg = $('verifyAccountMsg');
  const label = btn.querySelector('[data-verify-label]') || btn;
  btn.disabled = true;
  const prev = label.textContent;
  label.textContent = 'Opening Walmart…';
  msg.className = 'text-xs font-medium text-slate-500 block mt-1.5 text-center min-h-[16px]';
  msg.textContent = 'Opening Walmart in Chrome…';
  try {
    const res = await fetch('/api/account/verify', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) {
      msg.className = 'text-xs font-medium text-red-600 block mt-1.5 text-center min-h-[16px]';
      msg.textContent = data.error || 'Could not open Walmart';
    } else if (data.loggedIn) {
      msg.className = 'text-xs font-medium text-emerald-600 block mt-1.5 text-center min-h-[16px]';
      msg.textContent = `Signed in${data.email ? ` — ${maskEmail(data.email)}` : ''} ✓`;
    } else {
      msg.className = 'text-xs font-medium text-amber-600 block mt-1.5 text-center min-h-[16px]';
      msg.textContent = 'Not signed in — sign in on the Chrome window that opened; it saves automatically.';
    }
  } catch {
    msg.className = 'text-xs font-medium text-red-600 block mt-1.5 text-center min-h-[16px]';
    msg.textContent = 'Verify failed — is the dashboard server running?';
  } finally {
    btn.disabled = false;
    label.textContent = prev;
    refreshStatus();
  }
});

/* ================================================================
   Save All
   ================================================================ */

$('saveAllBtn').addEventListener('click', async () => {
  const globalMsg = $('globalSaveMsg');
  globalMsg.textContent = 'Saving…';
  globalMsg.className = 'text-[11px] text-center font-medium min-h-[14px] text-slate-500';
  const okSettings = await saveSettings($('productSaveMsg'));
  let okProfile = true;
  if ($('profileEmailInput').value.trim() || profileDirty) {
    okProfile = await saveProfile($('profileSaveMsg'));
  }
  const ok = okSettings && okProfile;
  globalMsg.textContent = ok ? 'All saved ✓' : 'Check errors';
  globalMsg.className = `text-[11px] text-center font-medium min-h-[14px] ${ok ? 'text-emerald-600' : 'text-red-600'}`;
  setTimeout(() => { globalMsg.textContent = ''; }, 4000);
});

/* ================================================================
   Bot controls + log actions
   ================================================================ */

startBtn.addEventListener('click', async () => {
  setBadge('starting');
  const res = await fetch('/api/bot/start', { method: 'POST' });
  const data = await res.json();
  if (!data.ok) appendLog({ level: 'error', message: data.error, timestamp: new Date().toISOString() });
  await refreshStatus();
});

stopBtn.addEventListener('click', async () => {
  setBadge('stopping');
  startBtn.disabled = true;
  stopBtn.disabled = true;
  try {
    await fetch('/api/bot/stop', { method: 'POST' });
  } finally {
    await refreshStatus();
  }
});

$('clearLogBtn').addEventListener('click', async () => {
  logView.innerHTML = '';
  if (rawConsole) rawConsole.innerHTML = '';
  try { await fetch('/api/logs/clear', { method: 'POST' }); } catch { /* view already cleared */ }
});

$('copyLogBtn').addEventListener('click', async () => {
  const btn = $('copyLogBtn');
  const lines = [...logView.querySelectorAll('.log-line')].map((el) => el.textContent);
  const text = lines.join('\n');
  if (!text) {
    const prev = btn.textContent;
    btn.textContent = 'Log empty';
    setTimeout(() => { btn.textContent = prev; }, 1500);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    const prev = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => { btn.textContent = prev; }, 1500);
  } catch {
    btn.textContent = 'Copy failed';
    setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
  }
});

function formatLogEntry(entry) {
  const ts = entry.timestamp || '';
  const level = String(entry.level || 'info').toUpperCase().padEnd(5);
  return `${ts}  ${level}  ${entry.message || ''}`;
}

function logTextFromDom() {
  const source = (rawConsole && rawConsole.querySelectorAll('.log-line').length) ? rawConsole : logView;
  return [...source.querySelectorAll('.log-line')].map((el) => el.textContent).join('\n');
}

function triggerTxtDownload(text, filename) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function downloadFullLog(btn) {
  const prev = btn.textContent;
  let text = '';
  try {
    const res = await fetch('/api/logs');
    const logs = await res.json();
    if (Array.isArray(logs) && logs.length) {
      text = logs.map(formatLogEntry).join('\n') + '\n';
    }
  } catch {
    text = '';
  }
  if (!text.trim()) text = logTextFromDom();
  if (!text.trim()) {
    btn.textContent = 'Log empty';
    setTimeout(() => { btn.textContent = prev; }, 1500);
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  triggerTxtDownload(text, `masterwal-log-${stamp}.txt`);
  btn.textContent = 'Downloaded';
  setTimeout(() => { btn.textContent = prev; }, 1500);
}

for (const btn of document.querySelectorAll('.download-log-btn')) {
  btn.addEventListener('click', () => downloadFullLog(btn));
}

/* ================================================================
   Boot
   ================================================================ */

loadHistory();
connectLogStream();
loadSettings();
refreshStatus();
tickClock();
setInterval(tickClock, 1000);
setInterval(refreshStatus, 2000);
