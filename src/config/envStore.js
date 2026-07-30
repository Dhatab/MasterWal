const fs = require('fs');
const path = require('path');

const ENV_PATH = path.join(__dirname, '../../.env');

function readEnvFile() {
    if (!fs.existsSync(ENV_PATH)) return {};
    const lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
    const env = {};
    for (const line of lines) {
        if (!line || line.startsWith('#')) continue;
        const idx = line.indexOf('=');
        if (idx === -1) continue;
        env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    return env;
}

function dedupeItemIds(itemIds) {
    const seen = new Set();
    const out = [];
    for (const t of itemIds || []) {
        const key = String(t).trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    return out;
}

function writeEnvFile(updates) {
    const existing = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
    const lines = existing.split(/\r?\n/);
    const keysWritten = new Set();

    const newLines = lines.filter((line) => {
        if (!line || line.startsWith('#') || !line.includes('=')) return true;
        const key = line.slice(0, line.indexOf('=')).trim();
        if (!(key in updates)) return true;
        if (keysWritten.has(key)) return false;
        keysWritten.add(key);
        return true;
    }).map(line => {
        if (!line || line.startsWith('#') || !line.includes('=')) return line;
        const key = line.slice(0, line.indexOf('=')).trim();
        if (!(key in updates)) return line;
        return `${key}=${updates[key]}`;
    });

    for (const [key, value] of Object.entries(updates)) {
        if (!keysWritten.has(key)) {
            newLines.push(`${key}=${value}`);
        }
    }

    fs.writeFileSync(ENV_PATH, `${newLines.filter(l => l !== undefined).join('\n').trim()}\n`, 'utf8');
}

function maskEmail(email) {
    if (!email || !email.includes('@')) return '';
    const [local, domain] = email.split('@');
    const masked = local.length <= 2 ? `${local[0]}***` : `${local.slice(0, 2)}***`;
    return `${masked}@${domain}`;
}

function parseItemLabels(raw) {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function parseItemMaxPrices(raw) {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const prices = {};
        for (const [itemId, value] of Object.entries(parsed)) {
            const n = parseFloat(value);
            if (itemId && Number.isFinite(n)) prices[itemId] = n;
        }
        return prices;
    } catch {
        return {};
    }
}

function getSettingsForDashboard() {
    const env = readEnvFile();
    return {
        itemIds: dedupeItemIds(env.ITEM_IDS ? env.ITEM_IDS.split(',').map(t => t.trim()).filter(Boolean) : []),
        itemLabels: parseItemLabels(env.ITEM_LABELS),
        itemMaxPrices: parseItemMaxPrices(env.ITEM_MAX_PRICES),
        itemDisabled: dedupeItemIds(env.ITEM_DISABLED ? env.ITEM_DISABLED.split(',').map(t => t.trim()).filter(Boolean) : []),
        pollInterval: parseInt(env.POLL_INTERVAL, 10) || 2000,
        chromeDebugUrl: env.CHROME_DEBUG_URL || 'http://127.0.0.1:9223',
        zip: env.ZIP || '10001',
        state: env.STATE || 'NY',
        walmartEmail: env.WALMART_EMAIL || '',
        hasPassword: !!(env.WALMART_PASSWORD && env.WALMART_PASSWORD.length > 0),
        autoOpenQueue: env.AUTO_OPEN_QUEUE !== 'false',
        fastPollIntervalMs: parseInt(env.FAST_POLL_INTERVAL, 10) || 500,
        fastPollDurationMin: Math.round((parseInt(env.FAST_POLL_DURATION_MS, 10) || 600000) / 60000),
        scheduleEnabled: env.SCHEDULE_ENABLED === 'true',
        scheduleStart: env.SCHEDULE_START || '03:00',
        scheduleEnd: env.SCHEDULE_END || '05:00',
        scheduleTimezone: env.SCHEDULE_TIMEZONE || 'America/New_York',
        monitorProxies: (env.MONITOR_PROXIES || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean),
        fallbackProxy: env.MONITOR_PROXY_FALLBACK || '',
    };
}

function getProfileForDashboard() {
    const env = readEnvFile();
    return {
        walmartEmail: env.WALMART_EMAIL || '',
        hasPassword: !!(env.WALMART_PASSWORD && env.WALMART_PASSWORD.length > 0),
    };
}

// Only writes the fields provided in the body. Anything omitted (e.g. Discord
// webhook, Chrome debug URL — now hidden from the dashboard) is preserved in .env.
function saveSettings(body = {}) {
    const updates = {};

    if (body.itemIds !== undefined) {
        updates.ITEM_IDS = dedupeItemIds(body.itemIds).join(',');
    }
    if (body.itemLabels !== undefined) {
        const labels = body.itemLabels && typeof body.itemLabels === 'object' ? body.itemLabels : {};
        updates.ITEM_LABELS = JSON.stringify(labels);
    }
    if (body.itemDisabled !== undefined) {
        updates.ITEM_DISABLED = dedupeItemIds(body.itemDisabled).join(',');
    }
    if (body.itemMaxPrices !== undefined) {
        const env = readEnvFile();
        const maxPrices = parseItemMaxPrices(env.ITEM_MAX_PRICES);
        if (body.itemMaxPrices && typeof body.itemMaxPrices === 'object') {
            for (const [itemId, value] of Object.entries(body.itemMaxPrices)) {
                const n = parseFloat(value);
                if (itemId && Number.isFinite(n)) maxPrices[itemId] = n;
            }
        }
        updates.ITEM_MAX_PRICES = JSON.stringify(maxPrices);
    }
    if (body.pollInterval !== undefined) updates.POLL_INTERVAL = String(body.pollInterval || 2000);
    if (body.chromeDebugUrl !== undefined) updates.CHROME_DEBUG_URL = body.chromeDebugUrl || 'http://127.0.0.1:9223';
    if (body.zip !== undefined) updates.ZIP = body.zip || '10001';
    if (body.state !== undefined) updates.STATE = body.state || 'NY';
    if (body.autoOpenQueue !== undefined) updates.AUTO_OPEN_QUEUE = body.autoOpenQueue === false ? 'false' : 'true';
    if (body.fastPollIntervalMs !== undefined) updates.FAST_POLL_INTERVAL = String(body.fastPollIntervalMs || 500);
    if (body.fastPollDurationMin !== undefined) updates.FAST_POLL_DURATION_MS = String((body.fastPollDurationMin || 10) * 60000);
    if (body.scheduleEnabled !== undefined) updates.SCHEDULE_ENABLED = body.scheduleEnabled ? 'true' : 'false';
    if (body.scheduleStart !== undefined) updates.SCHEDULE_START = body.scheduleStart || '03:00';
    if (body.scheduleEnd !== undefined) updates.SCHEDULE_END = body.scheduleEnd || '05:00';
    if (body.scheduleTimezone !== undefined) updates.SCHEDULE_TIMEZONE = body.scheduleTimezone || 'America/New_York';
    if (body.discordWebhook !== undefined) updates.DISCORD_WEBHOOK = (body.discordWebhook || '').trim();
    if (body.monitorProxies !== undefined) {
        const list = Array.isArray(body.monitorProxies)
            ? body.monitorProxies
            : String(body.monitorProxies || '').split(/[\n,]+/);
        updates.MONITOR_PROXIES = list.map(s => String(s).trim()).filter(Boolean).join(',');
    }
    if (body.fallbackProxy !== undefined) updates.MONITOR_PROXY_FALLBACK = String(body.fallbackProxy || '').trim();

    writeEnvFile(updates);
}

function saveProfile({ walmartEmail, walmartPassword }) {
    const updates = {
        WALMART_EMAIL: (walmartEmail || '').trim(),
    };
    if (walmartPassword && String(walmartPassword).trim()) {
        updates.WALMART_PASSWORD = String(walmartPassword).trim();
    }
    writeEnvFile(updates);
}

module.exports = {
    readEnvFile,
    writeEnvFile,
    getSettingsForDashboard,
    getProfileForDashboard,
    saveSettings,
    saveProfile,
    ENV_PATH,
    maskEmail,
};
