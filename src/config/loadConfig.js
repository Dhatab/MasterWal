const dotenv = require('dotenv');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VISITOR_ID_PATH = path.join(__dirname, '../../data/visitor-id.txt');

function getOrCreateVisitorId() {
    if (process.env.VISITOR_ID) {
        return process.env.VISITOR_ID;
    }
    if (fs.existsSync(VISITOR_ID_PATH)) {
        const stored = fs.readFileSync(VISITOR_ID_PATH, 'utf8').trim();
        if (stored) return stored;
    }
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 32);
    fs.mkdirSync(path.dirname(VISITOR_ID_PATH), { recursive: true });
    fs.writeFileSync(VISITOR_ID_PATH, id, 'utf8');
    return id;
}

// Cap auto-scaled concurrency so we check the whole watchlist in one wave
// without opening so many parallel page.evaluate fetches that PerimeterX trips.
const MAX_AUTO_CONCURRENCY = 8;

function loadConfig() {
    dotenv.config({ path: path.join(__dirname, '../../.env'), override: true });

    const itemIds = (() => {
        const raw = process.env.ITEM_IDS ? process.env.ITEM_IDS.split(',').map(t => t.trim()).filter(Boolean) : [];
        const disabled = new Set(
            (process.env.ITEM_DISABLED || '').split(',').map(t => t.trim()).filter(Boolean)
        );
        const seen = new Set();
        return raw.filter(t => {
            if (seen.has(t) || disabled.has(t)) return false;
            seen.add(t);
            return true;
        });
    })();

    // If MONITOR_CONCURRENCY isn't explicitly set, default to one worker per
    // watched item (capped) so a single pass scans everything simultaneously.
    const envConcurrency = parseInt(process.env.MONITOR_CONCURRENCY, 10);
    const monitorConcurrency = Number.isFinite(envConcurrency) && envConcurrency > 0
        ? envConcurrency
        : Math.min(Math.max(1, itemIds.length), MAX_AUTO_CONCURRENCY);

    return {
        headless: process.env.HEADLESS !== 'false',
        walmartEmail: process.env.WALMART_EMAIL,
        walmartPassword: process.env.WALMART_PASSWORD,
        discordWebhook: process.env.DISCORD_WEBHOOK,
        itemIds,
        pollInterval: parseInt(process.env.POLL_INTERVAL, 10) || 5000,
        fastPollIntervalMs: parseInt(process.env.FAST_POLL_INTERVAL, 10) || 500,
        fastPollDurationMs: parseInt(process.env.FAST_POLL_DURATION_MS, 10) || 300000,
        monitorConcurrency,
        scheduleEnabled: process.env.SCHEDULE_ENABLED === 'true',
        scheduleStart: process.env.SCHEDULE_START || '03:00',
        scheduleEnd: process.env.SCHEDULE_END || '05:00',
        scheduleTimezone: process.env.SCHEDULE_TIMEZONE || 'America/New_York',
        timeout: parseInt(process.env.TIMEOUT, 10) || 30000,
        // Per-request timeout for the stock-check fetch. Kept short so one hung
        // response can't stall a monitor worker (and therefore the whole pass).
        monitorFetchTimeoutMs: parseInt(process.env.MONITOR_FETCH_TIMEOUT_MS, 10) || 8000,
        stockBatchDelayMs: parseInt(process.env.STOCK_BATCH_DELAY_MS, 10) || 300,
        queuePageSettleMs: parseInt(process.env.QUEUE_PAGE_SETTLE_MS, 10) || 800,
        // Product-page traffic soft-block ("getting this item ready") → reload until /qp or join UI
        queueReadyRefreshIntervalMs: parseInt(process.env.QUEUE_READY_REFRESH_INTERVAL_MS, 10) || 1500,
        queueReadyRefreshWindowMs: parseInt(process.env.QUEUE_READY_REFRESH_WINDOW_MS, 10) || 75000,
        itemMaxPrices: (() => {
            try {
                const raw = process.env.ITEM_MAX_PRICES;
                if (!raw) return {};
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
        })(),
        itemLabels: (() => {
            try {
                const raw = process.env.ITEM_LABELS;
                if (!raw) return {};
                const parsed = JSON.parse(raw);
                return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
            } catch {
                return {};
            }
        })(),
        autoOpenQueue: process.env.AUTO_OPEN_QUEUE !== 'false',
        chromeDebugUrl: process.env.CHROME_DEBUG_URL || '',
        chromeDebugPort: parseInt(process.env.CHROME_DEBUG_PORT, 10) || 9223,
        autoLaunchChrome: process.env.AUTO_LAUNCH_CHROME !== 'false',
        keepChromeOpen: process.env.KEEP_CHROME_OPEN !== 'false',
        chromeStartMinimized: process.env.CHROME_START_MINIMIZED !== 'false',
        zip: process.env.ZIP || '10001',
        state: process.env.STATE || 'NY',
        visitorId: getOrCreateVisitorId(),
        dashboardPort: parseInt(process.env.DASHBOARD_PORT, 10) || 3848,
    };
}

module.exports = loadConfig;
