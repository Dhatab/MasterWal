const $ = (id) => document.getElementById(id);
const DASHBOARD_UI_VERSION = 'v6';
console.info(`[MasterWal] dashboard UI ${DASHBOARD_UI_VERSION}`);

const logView = $('logView');
const botBadge = $('botBadge');
const startBtn = $('startBtn');
const stopBtn = $('stopBtn');
const productForm = $('productForm');
const botForm = $('botForm');
const profileForm = $('profileForm');
const skuRows = $('skuRows');

let productDirty = false;
let botDirty = false;
let profileDirty = false;
let saveInFlight = false;

/* ================================================================
   Sidebar navigation
   ================================================================ */

const PAGE_META = {
  dashboard: { title: 'Dashboard', subtitle: 'Live stock and queue activity' },
  products: { title: 'Products', subtitle: 'Item SKUs the bot watches' },
  bot: { title: 'Bot Settings', subtitle: 'Monitor speed, queue, and schedule' },
  profile: { title: 'Account', subtitle: 'Walmart sign-in for queue joins' },
};

function showPage(page) {
  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.classList.toggle('active', btn.dataset.page === page);
  }
  for (const sec of document.querySelectorAll('.page')) {
    sec.classList.toggle('active', sec.id === `page-${page}`);
  }
  const meta = PAGE_META[page] || PAGE_META.dashboard;
  $('pageTitle').textContent = meta.title;
  $('pageSubtitle').textContent = meta.subtitle;
}

for (const btn of document.querySelectorAll('.nav-item')) {
  btn.addEventListener('click', () => showPage(btn.dataset.page));
}

/* ================================================================
   Dirty tracking
   ================================================================ */

productForm.addEventListener('input', () => { productDirty = true; $('productSaveMsg').textContent = ''; });
productForm.addEventListener('change', () => { productDirty = true; });
botForm.addEventListener('input', () => { botDirty = true; $('botSaveMsg').textContent = ''; });
botForm.addEventListener('change', () => { botDirty = true; });
profileForm.addEventListener('input', () => { profileDirty = true; $('profileSaveMsg').textContent = ''; });

function isEditing(form) {
  return form.contains(document.activeElement);
}

/* ================================================================
   Log
   ================================================================ */

function appendLog(entry) {
  const line = document.createElement('div');
  line.className = `log-line ${entry.level || 'info'}`;
  const time = new Date(entry.timestamp).toLocaleTimeString();
  line.textContent = `[${time}] ${entry.message}`;
  logView.appendChild(line);
  logView.scrollTop = logView.scrollHeight;
}

function setBadge(state) {
  botBadge.className = `badge badge-${state}`;
  botBadge.textContent = state;
  startBtn.disabled = state === 'running' || state === 'starting';
  stopBtn.disabled = state === 'stopped' || state === 'stopping';
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return email || '';
  const [local, domain] = email.split('@');
  const masked = local.length <= 2 ? `${local[0]}***` : `${local.slice(0, 2)}***`;
  return `${masked}@${domain}`;
}

/* ================================================================
   Product (SKU) rows
   ================================================================ */

function createSkuRow(sku = '', label = '', enabled = true) {
  const row = document.createElement('div');
  row.className = `tcin-row${enabled ? '' : ' tcin-disabled'}`;

  const toggle = document.createElement('label');
  toggle.className = 'tcin-enabled';
  toggle.title = 'Watch this item';
  const toggleInput = document.createElement('input');
  toggleInput.type = 'checkbox';
  toggleInput.className = 'tcin-enabled-input';
  toggleInput.checked = enabled !== false;
  const toggleTrack = document.createElement('span');
  toggleTrack.className = 'tcin-enabled-track';
  toggle.append(toggleInput, toggleTrack);
  toggleInput.addEventListener('change', () => {
    row.classList.toggle('tcin-disabled', !toggleInput.checked);
    productDirty = true;
    updateToggleAllLabel();
  });

  const num = document.createElement('input');
  num.type = 'text';
  num.className = 'tcin-num';
  num.placeholder = '19620004893';
  num.inputMode = 'numeric';
  num.value = sku;

  const desc = document.createElement('input');
  desc.type = 'text';
  desc.className = 'tcin-desc';
  desc.placeholder = 'Description (optional)';
  desc.value = label;

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tcin-remove';
  remove.title = 'Remove item';
  remove.setAttribute('aria-label', 'Remove item');
  remove.textContent = '\u00d7';
  remove.addEventListener('click', () => {
    row.remove();
    if (!skuRows.children.length) skuRows.appendChild(createSkuRow());
    productDirty = true;
  });

  row.append(toggle, num, desc, remove);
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

// The master toggle flips every SKU on or off. If any are currently on it turns
// them all off; otherwise it turns them all on. Label reflects the next action.
function updateToggleAllLabel() {
  const btn = $('toggleAllSkusBtn');
  if (!btn) return;
  const inputs = [...skuRows.querySelectorAll('.tcin-enabled-input')];
  const anyOn = inputs.some((i) => i.checked);
  btn.textContent = anyOn ? 'Turn all off' : 'Turn all on';
}

function collectProducts() {
  const itemIds = [];
  const itemLabels = {};
  const itemDisabled = [];
  const seen = new Set();
  for (const row of skuRows.querySelectorAll('.tcin-row')) {
    const sku = row.querySelector('.tcin-num').value.trim();
    if (!sku || seen.has(sku)) continue;
    seen.add(sku);
    itemIds.push(sku);
    const label = row.querySelector('.tcin-desc').value.trim();
    if (label) itemLabels[sku] = label;
    const enabled = row.querySelector('.tcin-enabled-input').checked;
    if (!enabled) itemDisabled.push(sku);
  }
  return { itemIds, itemLabels, itemDisabled };
}

$('addSkuBtn').addEventListener('click', () => {
  const row = createSkuRow();
  skuRows.appendChild(row);
  row.querySelector('.tcin-num').focus();
  productDirty = true;
  updateToggleAllLabel();
});

$('toggleAllSkusBtn').addEventListener('click', async () => {
  const inputs = [...skuRows.querySelectorAll('.tcin-enabled-input')];
  if (!inputs.length) return;
  const target = !inputs.some((i) => i.checked); // any on → all off, else all on
  for (const input of inputs) {
    input.checked = target;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  productDirty = true;
  updateToggleAllLabel();
  // Persist immediately so it takes effect (and hot-reloads a running bot).
  await saveSettings($('productSaveMsg'));
});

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
  if (!items.length) {
    $('productSaveMsg').className = 'save-msg error';
    $('productSaveMsg').textContent = 'No valid SKUs found in that file.';
    return;
  }
  fillSkuRows(items.map((i) => i.sku), Object.fromEntries(items.map((i) => [i.sku, i.label])), items.filter((i) => !i.enabled).map((i) => i.sku));
  productDirty = true;
  $('productSaveMsg').className = 'save-msg';
  $('productSaveMsg').textContent = `Imported ${items.length} item(s) — review and Save.`;
});

/* ================================================================
   Fill settings into forms
   ================================================================ */

function fillProductSettings(settings) {
  fillSkuRows(settings.itemIds || [], settings.itemLabels || {}, settings.itemDisabled || []);
}

function fillBotSettings(settings) {
  $('autoOpenQueueInput').checked = settings.autoOpenQueue !== false;
  $('pollInput').value = settings.pollInterval || 2000;
  $('fastPollInput').value = settings.fastPollIntervalMs || 500;
  $('fastPollDurationInput').value = settings.fastPollDurationMin || 10;
  $('scheduleEnabledInput').checked = !!settings.scheduleEnabled;
  $('scheduleStartInput').value = settings.scheduleStart || '03:00';
  $('scheduleEndInput').value = settings.scheduleEnd || '05:00';
}

function fillProfile(profile) {
  $('profileEmailInput').value = profile.walmartEmail || '';
  $('profilePasswordInput').value = '';
  $('passwordHint').textContent = profile.hasPassword ? 'Password saved' : 'Password required before starting bot';
}

/* ================================================================
   Watchlist + status
   ================================================================ */

const PHASE_LABELS = {
  watching: 'Watching',
  walmart_hit: 'Walmart live',
  queue_detected: 'Queue detected',
  getting_ready: 'Getting ready',
  queue_opened: 'Queue opened',
  soft_blocked: 'Blocked (retrying)',
  skip: '3rd party',
};

function stockLabel(row) {
  if (row.stockInStock) return 'Walmart live';
  if (row.stockReason === 'third_party_seller') {
    return row.sellerName ? `3rd party (${row.sellerName})` : '3rd party';
  }
  if (row.stockReason === 'queue_detected' || row.stockReason === 'queue_redirect') return 'Queue';
  if (row.stockReason === 'getting_ready') return 'Getting ready';
  if (row.stockReason === 'soft_blocked') return 'Blocked';
  if (row.stockReason === 'pending') return 'Pending';
  return `OOS (${row.stockReason})`;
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
  if (!isLive) {
    view.innerHTML = '<p class="watch-empty">Start the bot to see live stock and queue status per item.</p>';
    hint.textContent = '';
    hint.classList.remove('fast-active');
    return;
  }

  if (!rows.length) {
    view.innerHTML = '<p class="watch-empty">Add item SKUs on the Products page.</p>';
    hint.textContent = '';
    return;
  }

  const table = document.createElement('table');
  table.className = 'watch-grid';
  table.innerHTML = `
    <thead>
      <tr>
        <th>Item</th>
        <th>Listing</th>
        <th>Price</th>
      </tr>
    </thead>
  `;
  const tbody = document.createElement('tbody');

  for (const row of rows) {
    const tr = document.createElement('tr');
    const stockClass = row.stockInStock ? 'stock-in' : 'stock-out';
    const stockText = stockLabel(row);
    const phaseClass = `phase-${row.phase}`;
    const phaseText = PHASE_LABELS[row.phase] || row.phase;
    const displayName = row.name || row.label || '';
    const priceText = row.price != null ? `$${row.price}` : '—';

    tr.innerHTML = `
      <td>
        <span class="watch-tcin">${row.itemId}</span>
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

  if (runtime?.fastPollActive) {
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

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function updateChromeCheck(chrome, bot) {
  const el = $('chromeCheck');
  el.classList.remove('ok', 'bad', 'pending');
  if (bot.state === 'running' && chrome.connected) {
    el.classList.add('ok');
    $('chromeStatus').textContent = `Running — ${chrome.browser || 'Chrome'}`;
  } else if (chrome.connected) {
    el.classList.add('ok');
    $('chromeStatus').textContent = 'Chrome ready — click Start Bot';
  } else {
    el.classList.add('pending');
    $('chromeStatus').textContent = 'Opens automatically on Start';
  }
}

function updateLoginCheck(bot, settings) {
  const el = $('loginCheck');
  el.classList.remove('ok', 'bad', 'pending');
  if (bot.state === 'running' && bot.runtime?.loggedIn) {
    el.classList.add('ok');
    $('loginStatus').textContent = `Logged in${settings.walmartEmail ? ` — ${maskEmail(settings.walmartEmail)}` : ''}`;
  } else if (bot.state === 'running') {
    el.classList.add('bad');
    $('loginStatus').textContent = 'Login required — check Chrome window';
  } else if (settings.walmartEmail && settings.hasPassword) {
    el.classList.add('pending');
    $('loginStatus').textContent = `Credentials saved — ${maskEmail(settings.walmartEmail)}`;
  } else {
    el.classList.add('bad');
    $('loginStatus').textContent = 'Add email + password on Account';
  }
}

function updateScheduleNote(schedule, botState) {
  const note = $('scheduleStatusNote');
  if (!note) return;
  if (!schedule?.enabled) {
    note.textContent = 'Schedule off — use Start Bot manually anytime.';
    note.classList.remove('schedule-active', 'schedule-paused');
    return;
  }
  note.textContent = schedule.message || '';
  note.classList.toggle('schedule-active', !!schedule.withinWindow && botState === 'running' && !schedule.paused);
  note.classList.toggle('schedule-paused', !!schedule.paused);
}

/* ================================================================
   Status polling
   ================================================================ */

async function refreshStatus() {
  const res = await fetch('/api/status');
  const data = await res.json();
  setBadge(data.bot.state);
  if (!productDirty && !saveInFlight && !isEditing(productForm)) {
    fillProductSettings(data.settings);
  }
  if (!botDirty && !saveInFlight && !isEditing(botForm)) {
    fillBotSettings(data.settings);
  }
  if (!profileDirty && !isEditing(profileForm) && data.profile) {
    fillProfile(data.profile);
  }
  updateChromeCheck(data.chrome, data.bot);
  updateLoginCheck(data.bot, data.settings);
  updateScheduleNote(data.schedule, data.bot.state);
  renderWatchlistStatus(data.bot, data.settings);
}

async function loadHistory() {
  const res = await fetch('/api/logs');
  const logs = await res.json();
  logView.innerHTML = '';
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
  };
}

async function saveSettings(msgEl) {
  const body = collectSettingsBody();
  if (!body.itemIds.length) {
    if (msgEl) { msgEl.className = 'save-msg error'; msgEl.textContent = 'Add at least one SKU'; }
    return false;
  }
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
      if (msgEl) {
        msgEl.className = 'save-msg';
        msgEl.textContent = data.reload?.reloaded ? 'Saved — applied to running bot' : 'Saved to .env';
      }
      fillProductSettings(data.settings);
      fillBotSettings(data.settings);
      return true;
    }
    if (msgEl) { msgEl.className = 'save-msg error'; msgEl.textContent = data.error || 'Save failed'; }
    return false;
  } finally {
    saveInFlight = false;
  }
}

async function saveProfile(msgEl) {
  const email = $('profileEmailInput').value.trim();
  const password = $('profilePasswordInput').value;
  if (!email) {
    if (msgEl) { msgEl.className = 'save-msg error'; msgEl.textContent = 'Walmart email is required'; }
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
    if (msgEl) { msgEl.className = 'save-msg'; msgEl.textContent = 'Account saved to .env'; }
    fillProfile(data.profile);
    $('profilePasswordInput').value = '';
    return true;
  }
  if (msgEl) { msgEl.className = 'save-msg error'; msgEl.textContent = data.error || 'Save failed'; }
  return false;
}

productForm.addEventListener('submit', (e) => { e.preventDefault(); saveSettings($('productSaveMsg')); });
botForm.addEventListener('submit', (e) => { e.preventDefault(); saveSettings($('botSaveMsg')); });
profileForm.addEventListener('submit', (e) => { e.preventDefault(); saveProfile($('profileSaveMsg')); });

$('verifyAccountBtn').addEventListener('click', async () => {
  const btn = $('verifyAccountBtn');
  const msg = $('verifyAccountMsg');
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = 'Opening Walmart…';
  msg.className = 'save-msg';
  msg.textContent = 'Opening Walmart in Chrome…';
  try {
    const res = await fetch('/api/account/verify', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) {
      msg.className = 'save-msg error';
      msg.textContent = data.error || 'Could not open Walmart';
    } else if (data.loggedIn) {
      msg.className = 'save-msg';
      msg.textContent = `Signed in${data.email ? ` — ${maskEmail(data.email)}` : ''} ✓`;
    } else {
      msg.className = 'save-msg error';
      msg.textContent = 'Not signed in — sign in on the Chrome window that just opened; it saves automatically.';
    }
  } catch (err) {
    msg.className = 'save-msg error';
    msg.textContent = 'Verify failed — is the dashboard server running?';
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
    refreshStatus();
  }
});

$('saveAllBtn').addEventListener('click', async () => {
  const globalMsg = $('globalSaveMsg');
  globalMsg.className = 'save-msg save-msg-side';
  globalMsg.textContent = 'Saving…';
  const okSettings = await saveSettings($('productSaveMsg'));
  let okProfile = true;
  if ($('profileEmailInput').value.trim() || profileDirty) {
    okProfile = await saveProfile($('profileSaveMsg'));
  }
  globalMsg.className = okSettings && okProfile ? 'save-msg save-msg-side' : 'save-msg save-msg-side error';
  globalMsg.textContent = okSettings && okProfile ? 'All saved' : 'Check errors';
  setTimeout(() => { globalMsg.textContent = ''; }, 4000);
});

/* ================================================================
   Bot controls + log actions
   ================================================================ */

startBtn.addEventListener('click', async () => {
  setBadge('starting');
  const res = await fetch('/api/bot/start', { method: 'POST' });
  const data = await res.json();
  if (!data.ok) {
    appendLog({ level: 'error', message: data.error, timestamp: new Date().toISOString() });
  }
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
  try {
    await fetch('/api/logs/clear', { method: 'POST' });
  } catch {
    // client view already cleared
  }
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
    setTimeout(() => { btn.textContent = 'Copy log'; }, 1500);
  }
});

/* ================================================================
   Boot
   ================================================================ */

loadHistory();
connectLogStream();
loadSettings();
refreshStatus();
setInterval(refreshStatus, 2000);
