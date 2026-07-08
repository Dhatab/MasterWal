const $ = (id) => document.getElementById(id);
const DASHBOARD_UI_VERSION = 'v3';

console.info(`[MasterWal] dashboard UI ${DASHBOARD_UI_VERSION}`);

const logView = $('logView');
const botBadge = $('botBadge');
const startBtn = $('startBtn');
const stopBtn = $('stopBtn');
const productForm = $('productForm');
const monitorForm = $('monitorForm');
const locationForm = $('locationForm');
const profileForm = $('profileForm');

let productDirty = false;
let monitorDirty = false;
let locationDirty = false;
let profileDirty = false;
let settingsSaveInFlight = false;

function markProductDirty() {
  productDirty = true;
  $('productSaveMsg').textContent = '';
}

function markMonitorDirty() {
  monitorDirty = true;
  $('monitorSaveMsg').textContent = '';
}

function markLocationDirty() {
  locationDirty = true;
  $('locationSaveMsg').textContent = '';
}

productForm.addEventListener('input', markProductDirty);
productForm.addEventListener('change', markProductDirty);
productForm.addEventListener('paste', markProductDirty);
monitorForm.addEventListener('input', markMonitorDirty);
monitorForm.addEventListener('change', markMonitorDirty);
monitorForm.addEventListener('paste', markMonitorDirty);
locationForm.addEventListener('input', markLocationDirty);
locationForm.addEventListener('change', markLocationDirty);
locationForm.addEventListener('paste', markLocationDirty);
profileForm.addEventListener('input', () => {
  profileDirty = true;
  $('profileSaveMsg').textContent = '';
});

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

const itemRows = $('itemRows');

function createItemRow(itemId = '', label = '', maxPrice = '') {
  const row = document.createElement('div');
  row.className = 'tcin-row item-row';

  const num = document.createElement('input');
  num.type = 'text';
  num.className = 'tcin-num';
  num.placeholder = '19620004893';
  num.inputMode = 'numeric';
  num.value = itemId;

  const maxInput = document.createElement('input');
  maxInput.type = 'text';
  maxInput.className = 'item-max-price';
  maxInput.inputMode = 'decimal';
  maxInput.placeholder = '59.99';
  maxInput.value = maxPrice !== '' && maxPrice != null ? String(maxPrice) : '';

  const desc = document.createElement('input');
  desc.type = 'text';
  desc.className = 'tcin-label';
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
    if (!itemRows.children.length) itemRows.appendChild(createItemRow());
    markProductDirty();
  });

  row.append(num, maxInput, desc, remove);
  return row;
}

function fillItemRows(itemIds, labels, maxPrices = {}) {
  itemRows.innerHTML = '';
  const list = (itemIds && itemIds.length) ? itemIds : [''];
  for (const t of list) {
    const key = String(t);
    const max = (maxPrices || {})[key] ?? (maxPrices || {})[t];
    itemRows.appendChild(createItemRow(key, (labels || {})[key] || (labels || {})[t] || '', max ?? ''));
  }
}

function mergeMaxPricesFromForm(base = {}) {
  const merged = { ...base };
  for (const row of itemRows.querySelectorAll('.item-row')) {
    const id = row.querySelector('.tcin-num')?.value?.trim();
    if (!id) continue;
    const max = parseFloat(row.querySelector('.item-max-price')?.value);
    if (Number.isFinite(max)) merged[id] = max;
  }
  return merged;
}

function dedupeItemIds(itemIds) {
  const seen = new Set();
  const out = [];
  for (const t of itemIds) {
    const key = String(t).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function collectItems() {
  const itemIds = [];
  const itemLabels = {};
  const itemMaxPrices = {};
  for (const row of itemRows.querySelectorAll('.item-row')) {
    const t = row.querySelector('.tcin-num').value.trim();
    if (!t) continue;
    itemIds.push(t);
    const label = row.querySelector('.tcin-label').value.trim();
    if (label) itemLabels[t] = label;
    const maxRaw = row.querySelector('.item-max-price').value;
    const max = parseFloat(maxRaw);
    if (Number.isFinite(max)) itemMaxPrices[t] = max;
  }
  return { itemIds: dedupeItemIds(itemIds), itemLabels, itemMaxPrices };
}

function collectAllSettings() {
  const { itemIds, itemLabels, itemMaxPrices } = collectItems();
  return {
    itemIds,
    itemLabels,
    itemMaxPrices,
    autoOpenQueue: $('autoOpenQueueInput').checked,
    discordWebhook: $('discordWebhookInput').value.trim(),
    pollInterval: parseInt($('pollInput').value, 10),
    fastPollIntervalMs: parseInt($('fastPollInput').value, 10) || 500,
    fastPollDurationMin: parseInt($('fastPollDurationInput').value, 10) || 5,
    zip: $('zipInput').value.trim(),
    state: $('stateInput').value.trim().toUpperCase(),
    chromeDebugUrl: $('chromeUrlInput').value.trim(),
    scheduleEnabled: $('scheduleEnabledInput').checked,
    scheduleStart: $('scheduleStartInput').value || '03:00',
    scheduleEnd: $('scheduleEndInput').value || '05:00',
    scheduleTimezone: 'America/New_York',
  };
}

$('addItemBtn').addEventListener('click', () => {
  const row = createItemRow();
  itemRows.appendChild(row);
  row.querySelector('.tcin-num').focus();
  markProductDirty();
});

function fillProductSettings(settings) {
  const itemIds = dedupeItemIds(settings.itemIds || []);
  fillItemRows(itemIds, settings.itemLabels, settings.itemMaxPrices || {});
  $('autoOpenQueueInput').checked = settings.autoOpenQueue !== false;
  $('discordWebhookInput').value = settings.discordWebhook || '';
}

function fillMonitorSettings(settings) {
  $('pollInput').value = settings.pollInterval || 5000;
  $('fastPollInput').value = settings.fastPollIntervalMs || 500;
  $('fastPollDurationInput').value = settings.fastPollDurationMin || 5;
  $('chromeUrlInput').value = settings.chromeDebugUrl || 'http://127.0.0.1:9223';
  $('scheduleEnabledInput').checked = !!settings.scheduleEnabled;
  $('scheduleStartInput').value = settings.scheduleStart || '03:00';
  $('scheduleEndInput').value = settings.scheduleEnd || '05:00';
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

function fillLocationSettings(settings) {
  $('zipInput').value = settings.zip || '10001';
  $('stateInput').value = settings.state || 'NY';
}

function fillSettings(settings) {
  fillProductSettings(settings);
  fillMonitorSettings(settings);
  fillLocationSettings(settings);
}

const PHASE_LABELS = {
  watching: 'Watching',
  walmart_hit: 'Walmart hit',
  skip: '3rd party / over max',
  queue_opened: 'Queue opened',
};

function stockLabel(row) {
  if (row.stockInStock) return 'Walmart OK';
  if (row.stockReason === 'third_party_seller') {
    return row.sellerName ? `3rd party (${row.sellerName})` : '3rd party';
  }
  if (row.stockReason === 'price_above_max') return 'Over max';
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

  if (!rows.length) {
    view.innerHTML = '<p class="watch-empty">Add item IDs in Product Settings.</p>';
    hint.textContent = '';
    return;
  }

  const isLive = bot.state === 'running' || bot.state === 'starting';
  if (!isLive) {
    view.innerHTML = '<p class="watch-empty">Start the bot to see live stock status per item.</p>';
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
        <th>Price / Max</th>
        <th>Status</th>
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
    const maxText = row.maxPrice != null ? `$${row.maxPrice}` : '—';

    tr.innerHTML = `
      <td>
        <span class="watch-tcin">${row.itemId}</span>
        ${displayName ? `<span class="watch-label">${displayName}</span>` : ''}
      </td>
      <td><span class="watch-pill ${stockClass}">${stockText}</span></td>
      <td>${priceText} / ${maxText}</td>
      <td><span class="watch-pill ${phaseClass}">${phaseText}</span></td>
    `;
    tbody.appendChild(tr);
  }

  table.appendChild(tbody);
  view.innerHTML = '';
  view.appendChild(table);

  if (runtime?.fastPollActive) {
    hint.textContent = `Fast poll active — checking every ${runtime.currentPollIntervalMs}ms`;
    hint.classList.add('fast-active');
  } else if (bot.state === 'starting') {
    hint.textContent = 'Starting monitor…';
    hint.classList.remove('fast-active');
  } else {
    hint.textContent = `Parallel poll — every ${runtime?.currentPollIntervalMs || settings.pollInterval || 5000}ms (all items at once)`;
    hint.classList.remove('fast-active');
  }
}

function fillProfile(profile) {
  $('profileEmailInput').value = profile.walmartEmail || '';
  $('profilePasswordInput').value = '';
  $('passwordHint').textContent = profile.hasPassword ? 'Password saved' : 'Password required before starting bot';
}

function updateChromeCheck(chrome, bot) {
  const el = $('chromeCheck');
  el.classList.remove('ok', 'bad', 'pending');
  if (bot.state === 'running' && chrome.connected) {
    el.classList.add('ok');
    $('chromeStatus').textContent = `Running — ${chrome.browser || 'Chrome'} (saved profile)`;
  } else if (chrome.connected) {
    el.classList.add('ok');
    $('chromeStatus').textContent = 'Chrome ready — click Start Bot';
  } else {
    el.classList.add('pending');
    $('chromeStatus').textContent = 'Will open automatically when you start the bot';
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
    $('loginStatus').textContent = 'Add Walmart email + password in Account settings';
  }
}

function updateDiscordCheck(settings) {
  const el = $('discordCheck');
  el.classList.remove('ok', 'bad', 'pending');
  if (settings.discordConfigured) {
    el.classList.add('ok');
    $('discordStatus').textContent = 'Webhook configured — alerts will send on stock';
  } else {
    el.classList.add('pending');
    $('discordStatus').textContent = 'Add Discord webhook in Product Settings';
  }
}

async function refreshStatus() {
  const res = await fetch('/api/status');
  const data = await res.json();
  setBadge(data.bot.state);
  if (!productDirty && !settingsSaveInFlight && !productForm.contains(document.activeElement)) {
    fillProductSettings(data.settings);
  }
  if (!monitorDirty && !settingsSaveInFlight && !monitorForm.contains(document.activeElement)) {
    fillMonitorSettings(data.settings);
  }
  if (!locationDirty && !settingsSaveInFlight && !locationForm.contains(document.activeElement)) {
    fillLocationSettings(data.settings);
  }
  if (!profileDirty && data.profile) {
    fillProfile(data.profile);
  }
  updateChromeCheck(data.chrome, data.bot);
  updateLoginCheck(data.bot, data.settings);
  updateDiscordCheck(data.settings);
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
  source.onmessage = (event) => {
    appendLog(JSON.parse(event.data));
  };
  source.onerror = () => {
    source.close();
    setTimeout(connectLogStream, 3000);
  };
}

async function saveSettings(msgEl, clearDirty) {
  const currentRes = await fetch('/api/settings');
  const current = await currentRes.json();
  let body = collectAllSettings();
  body.itemMaxPrices = mergeMaxPricesFromForm({ ...(current.itemMaxPrices || {}), ...(body.itemMaxPrices || {}) });
  if (!body.itemIds.length) {
    body.itemIds = current.itemIds || [];
    body.itemLabels = { ...(current.itemLabels || {}), ...(body.itemLabels || {}) };
  }
  body = {
    ...current,
    ...body,
    itemLabels: { ...(current.itemLabels || {}), ...(body.itemLabels || {}) },
    itemMaxPrices: body.itemMaxPrices,
  };
  if (!body.itemIds.length) {
    msgEl.style.color = '#f87171';
    msgEl.textContent = 'Add at least one item ID';
    return false;
  }
  const missingMax = body.itemIds.filter((id) => {
    const key = String(id);
    return body.itemMaxPrices?.[key] == null && body.itemMaxPrices?.[id] == null;
  });
  if (missingMax.length) {
    msgEl.style.color = '#f87171';
    msgEl.textContent = `Set max price for: ${missingMax.join(', ')}`;
    return false;
  }
  settingsSaveInFlight = true;
  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (data.ok) {
      if (clearDirty === 'product') productDirty = false;
      if (clearDirty === 'monitor') monitorDirty = false;
      if (clearDirty === 'location') locationDirty = false;
      msgEl.style.color = '';
      msgEl.textContent = 'Saved to .env';
      if (data.reload?.reloaded) {
        msgEl.textContent += ' — applied to running bot';
      }
      fillSettings(data.settings || body);
      return true;
    }
    msgEl.style.color = '#f87171';
    msgEl.textContent = data.error || 'Save failed';
    return false;
  } finally {
    settingsSaveInFlight = false;
  }
}

productForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('productSaveMsg').textContent = '';
  await saveSettings($('productSaveMsg'), 'product');
});

monitorForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('monitorSaveMsg').textContent = '';
  await saveSettings($('monitorSaveMsg'), 'monitor');
});

locationForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  $('locationSaveMsg').textContent = '';
  await saveSettings($('locationSaveMsg'), 'location');
});

profileForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('profileSaveMsg');
  msg.textContent = '';
  const body = {
    walmartEmail: $('profileEmailInput').value.trim(),
    walmartPassword: $('profilePasswordInput').value,
  };
  if (!body.walmartEmail) {
    msg.style.color = '#f87171';
    msg.textContent = 'Walmart email is required';
    return;
  }
  const res = await fetch('/api/profile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (data.ok) {
    profileDirty = false;
    msg.style.color = '';
    msg.textContent = 'Account saved to .env';
    fillProfile(data.profile);
    $('profilePasswordInput').value = '';
    await refreshStatus();
  } else {
    msg.style.color = '#f87171';
    msg.textContent = data.error || 'Save failed';
  }
});

startBtn.addEventListener('click', async () => {
  $('productSaveMsg').textContent = '';
  $('monitorSaveMsg').textContent = '';
  $('locationSaveMsg').textContent = '';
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
    // ignore — client view already cleared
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

async function loadSettings() {
  const res = await fetch('/api/settings');
  const settings = await res.json();
  fillSettings(settings);
}

loadHistory();
connectLogStream();
loadSettings();
refreshStatus();
setInterval(refreshStatus, 2000);
