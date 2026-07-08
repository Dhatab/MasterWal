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
        pollInterval: parseInt(env.POLL_INTERVAL, 10) || 5000,
        chromeDebugUrl: env.CHROME_DEBUG_URL || 'http://127.0.0.1:9223',
        zip: env.ZIP || '10001',
        state: env.STATE || 'NY',
        walmartEmail: env.WALMART_EMAIL || '',
        hasPassword: !!(env.WALMART_PASSWORD && env.WALMART_PASSWORD.length > 0),
        discordConfigured: !!(env.DISCORD_WEBHOOK && !env.DISCORD_WEBHOOK.includes('...')),
        discordWebhook: env.DISCORD_WEBHOOK || '',
        autoOpenQueue: env.AUTO_OPEN_QUEUE !== 'false',
        fastPollIntervalMs: parseInt(env.FAST_POLL_INTERVAL, 10) || 500,
        fastPollDurationMin: Math.round((parseInt(env.FAST_POLL_DURATION_MS, 10) || 300000) / 60000),
        scheduleEnabled: env.SCHEDULE_ENABLED === 'true',
        scheduleStart: env.SCHEDULE_START || '03:00',
        scheduleEnd: env.SCHEDULE_END || '05:00',
        scheduleTimezone: env.SCHEDULE_TIMEZONE || 'America/New_York',
    };
}

function getProfileForDashboard() {
    const env = readEnvFile();
    return {
        walmartEmail: env.WALMART_EMAIL || '',
        hasPassword: !!(env.WALMART_PASSWORD && env.WALMART_PASSWORD.length > 0),
    };
}

function saveSettings({
    itemIds,
    itemLabels,
    itemMaxPrices,
    pollInterval,
    chromeDebugUrl,
    zip,
    state,
    autoOpenQueue,
    fastPollIntervalMs,
    fastPollDurationMin,
    scheduleEnabled,
    scheduleStart,
    scheduleEnd,
    scheduleTimezone,
    discordWebhook,
}) {
    const env = readEnvFile();
    const labels = itemLabels && typeof itemLabels === 'object' ? itemLabels : {};
    const maxPrices = parseItemMaxPrices(env.ITEM_MAX_PRICES);
    if (itemMaxPrices && typeof itemMaxPrices === 'object') {
        for (const [itemId, value] of Object.entries(itemMaxPrices)) {
            const n = parseFloat(value);
            if (itemId && Number.isFinite(n)) maxPrices[itemId] = n;
        }
    }
    const uniqueItemIds = dedupeItemIds(itemIds || []);
    writeEnvFile({
        ITEM_IDS: uniqueItemIds.join(','),
        ITEM_LABELS: JSON.stringify(labels),
        ITEM_MAX_PRICES: JSON.stringify(maxPrices),
        POLL_INTERVAL: String(pollInterval || 5000),
        CHROME_DEBUG_URL: chromeDebugUrl || 'http://127.0.0.1:9223',
        ZIP: zip || '10001',
        STATE: state || 'NY',
        AUTO_OPEN_QUEUE: autoOpenQueue === false ? 'false' : 'true',
        FAST_POLL_INTERVAL: String(fastPollIntervalMs || 500),
        FAST_POLL_DURATION_MS: String((fastPollDurationMin || 5) * 60000),
        SCHEDULE_ENABLED: scheduleEnabled ? 'true' : 'false',
        SCHEDULE_START: scheduleStart || '03:00',
        SCHEDULE_END: scheduleEnd || '05:00',
        SCHEDULE_TIMEZONE: scheduleTimezone || 'America/New_York',
        DISCORD_WEBHOOK: (discordWebhook || '').trim(),
    });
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
