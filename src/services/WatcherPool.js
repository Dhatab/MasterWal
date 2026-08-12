const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');
const chromeLauncher = require('./ChromeLauncher');
const logger = require('../utils/logger');

const WATCHER_PROFILE_DIR = path.join(__dirname, '../../data/watcher-chrome');

// Strip credentials for logs/UI — never print user:pass.
function proxyLabel(proxyUrl) {
    try {
        const u = new URL(proxyUrl);
        return `${u.hostname}:${u.port || '80'}`;
    } catch {
        return String(proxyUrl).replace(/\/\/[^@]*@/, '//***@');
    }
}

// Chrome's --proxy-server / context proxyServer wants scheme://host:port WITHOUT
// credentials; auth is answered via page.authenticate().
function splitProxy(proxyUrl) {
    const u = new URL(proxyUrl);
    const scheme = (u.protocol || 'http:').replace(':', '');
    return {
        server: `${scheme}://${u.hostname}:${u.port || (scheme === 'https' ? 443 : 80)}`,
        username: decodeURIComponent(u.username || ''),
        password: decodeURIComponent(u.password || ''),
    };
}

/**
 * Runs all stock monitoring through proxies in a SEPARATE, logged-out Chrome so
 * the user's logged-in "buyer" Chrome makes zero monitoring requests.
 *
 * - One isolated browser context per proxy (own cookies → own PerimeterX
 *   identity that can age and build trust).
 * - Items are assigned to proxies stably (same item → same proxy) so per-IP
 *   request rate is divided across the pool.
 * - Health: a proxy whose items keep coming back blocked is "rested" for a
 *   while; its items shift to the fallback proxy (if configured) or to the
 *   healthy proxies until it recovers.
 */
class WatcherPool {
    constructor(config) {
        this.config = config;
        this.browser = null;
        // proxyUrl -> { context, page, label, blockStreak, restUntil }
        this.watchers = [];
        this.fallbackWatcher = null;
        this.ready = false;
    }

    isActive() {
        return this.ready && this.watchers.length > 0;
    }

    async init() {
        const proxies = this.config.monitorProxies || [];
        if (!proxies.length) return false;

        const executablePath = chromeLauncher.findChromeExecutable() || undefined;
        fs.mkdirSync(WATCHER_PROFILE_DIR, { recursive: true });

        // Real Chrome, headful but parked far off-screen: real-browser fingerprint
        // without headless tells and without cluttering the user's screen/taskbar.
        this.browser = await puppeteer.launch({
            executablePath,
            headless: false,
            userDataDir: WATCHER_PROFILE_DIR,
            defaultViewport: null,
            args: [
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-blink-features=AutomationControlled',
                '--window-position=-32000,-32000',
                '--window-size=1280,900',
                '--mute-audio',
            ],
        });

        for (const proxyUrl of proxies) {
            try {
                const watcher = await this.createWatcher(proxyUrl);
                this.watchers.push(watcher);
                logger.info(`Watcher ready on proxy ${watcher.label}`);
            } catch (err) {
                logger.error(`Watcher proxy ${proxyLabel(proxyUrl)} failed to start — ${err.message}`);
            }
        }

        this.ready = this.watchers.length > 0;
        if (this.ready) {
            logger.info(`Watcher pool active — ${this.watchers.length} prox${this.watchers.length === 1 ? 'y' : 'ies'} carrying all monitoring; your Chrome stays silent for queues`);
        } else {
            logger.error('No watcher proxies came up — buyer Chrome will stay quiet; monitoring skipped until proxies recover');
        }
        return this.ready;
    }

    async createWatcher(proxyUrl) {
        const { server, username, password } = splitProxy(proxyUrl);
        const context = await this.browser.createBrowserContext({ proxyServer: server });
        const page = await context.newPage();
        if (username || password) {
            await page.authenticate({ username, password });
        }
        await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
        // Land on walmart.com once so this context gets its own PX cookies —
        // after that every stock check is just an in-page fetch.
        await page.goto('https://www.walmart.com', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        return {
            proxyUrl,
            label: proxyLabel(proxyUrl),
            context,
            page,
            blockStreak: 0,
            restUntil: 0,
            lastPassBlocked: 0,
            lastPassChecked: 0,
        };
    }

    async getFallbackWatcher() {
        if (!this.config.fallbackProxy) return null;
        if (this.fallbackWatcher && !this.fallbackWatcher.page.isClosed()) {
            return this.fallbackWatcher;
        }
        try {
            this.fallbackWatcher = await this.createWatcher(this.config.fallbackProxy);
            this.fallbackWatcher.isFallback = true;
            logger.warn(`Fallback proxy ${this.fallbackWatcher.label} activated (metered — used only while a main proxy rests)`);
            return this.fallbackWatcher;
        } catch (err) {
            logger.error(`Fallback proxy failed to start — ${err.message}`);
            return null;
        }
    }

    healthyWatchers() {
        const now = Date.now();
        return this.watchers.filter(w => now >= w.restUntil && !w.page.isClosed());
    }

    /**
     * Stable assignment: item i goes to proxy (i mod N) over the FULL pool, so
     * assignments don't reshuffle when a proxy rests. If an item's home proxy is
     * resting, it temporarily rides the fallback proxy or a healthy neighbor.
     */
    async assignItems(itemIds) {
        const total = this.watchers.length;
        const healthy = this.healthyWatchers();
        if (!total) return null;

        const groups = new Map(); // watcher -> itemIds[]
        let fallback = null;
        if (healthy.length < total && this.config.fallbackProxy) {
            fallback = await this.getFallbackWatcher();
        }

        itemIds.forEach((itemId, i) => {
            let w = this.watchers[i % total];
            if (Date.now() < w.restUntil || w.page.isClosed()) {
                w = fallback || healthy[i % Math.max(1, healthy.length)] || null;
            }
            if (!w) return; // nobody available — item skipped this pass
            if (!groups.has(w)) groups.set(w, []);
            groups.get(w).push(itemId);
        });

        return groups;
    }

    /**
     * Called after each pass with per-watcher block counts so burned proxies rest.
     */
    reportPass(watcher, checked, blocked) {
        watcher.lastPassChecked = checked;
        watcher.lastPassBlocked = blocked;
        if (checked > 0 && blocked >= Math.ceil(checked / 2)) {
            watcher.blockStreak += 1;
        } else if (blocked === 0) {
            watcher.blockStreak = 0;
        }

        const threshold = this.config.proxyRestAfterBlocks || 3;
        if (!watcher.isFallback && watcher.blockStreak >= threshold && Date.now() >= watcher.restUntil) {
            const restMs = this.config.proxyRestMs || 600000;
            watcher.restUntil = Date.now() + restMs;
            watcher.blockStreak = 0;
            logger.warn(`Proxy ${watcher.label} is getting blocked — resting it ${Math.round(restMs / 60000)} min (items shift to ${this.config.fallbackProxy ? 'fallback proxy' : 'other proxies'})`);
        }
    }

    getStatus() {
        const now = Date.now();
        const status = this.watchers.map(w => ({
            label: w.label,
            state: now < w.restUntil ? 'resting' : 'ok',
            restUntil: w.restUntil ? new Date(w.restUntil).toISOString() : null,
            blockStreak: w.blockStreak,
            lastPassChecked: w.lastPassChecked,
            lastPassBlocked: w.lastPassBlocked,
        }));
        if (this.fallbackWatcher) {
            status.push({
                label: `${this.fallbackWatcher.label} (fallback)`,
                state: 'ok',
                restUntil: null,
                blockStreak: this.fallbackWatcher.blockStreak,
                lastPassChecked: this.fallbackWatcher.lastPassChecked,
                lastPassBlocked: this.fallbackWatcher.lastPassBlocked,
            });
        }
        return status;
    }

    async shutdown() {
        this.ready = false;
        if (this.browser) {
            await this.browser.close().catch(() => {});
            this.browser = null;
        }
        this.watchers = [];
        this.fallbackWatcher = null;
    }
}

module.exports = WatcherPool;
