const puppeteer = require('puppeteer');
const logger = require('../utils/logger');
const WalmartAuthService = require('./WalmartAuthService');
const chromeLauncher = require('./ChromeLauncher');

class SessionService {
    constructor(config) {
        this.config = config;
        this.browser = null;
        this.page = null;
        this.apiWorkerPage = null;
        this.monitorPages = [];
        this.spareQueuePage = null;
        this.debugUrl = null;
    }

    async bootstrap() {
        logger.info('Starting Chrome with saved profile (Walmart login persists between runs)...');

        const { debugUrl, launched } = await chromeLauncher.ensureReady(this.config);
        this.debugUrl = debugUrl;

        if (launched) {
            logger.info('Chrome opened in background (minimized) — login saved in bot profile');
        } else {
            logger.info('Connected to existing Chrome session');
        }

        this.browser = await puppeteer.connect({
            browserURL: debugUrl,
            defaultViewport: null,
        });

        const pages = await this.browser.pages();
        this.page = pages.find(p => {
            const u = p.url();
            return u.includes('walmart.com') && !u.startsWith('chrome://');
        }) || pages[0];
        if (!this.page) {
            this.page = await this.browser.newPage();
        }

        await this.minimizeBrowserWindow();

        this.authService = new WalmartAuthService(this, this.config);
        this.loggedIn = await this.authService.loginRequired();

        await this.warmupSession();
        await this.minimizeBrowserWindow();

        logger.info('Session ready', { loggedIn: this.loggedIn });
        return this;
    }

    async restoreBrowserWindow(page = null) {
        try {
            await this.ensureBrowserAlive();
            const focusPage = page || this.page;
            if (focusPage?.bringToFront) {
                await focusPage.bringToFront();
            }

            const target = focusPage?.target?.() || this.browser?.target?.();
            if (!target) return;

            const client = await target.createCDPSession();
            const { windowId } = await client.send('Browser.getWindowForTarget', {
                targetId: target._targetId,
            });
            await client.send('Browser.setWindowBounds', {
                windowId,
                bounds: {
                    windowState: 'normal',
                    left: 80,
                    top: 40,
                    width: 1280,
                    height: 900,
                },
            });
        } catch (err) {
            logger.warn(`Chrome restore window skipped — ${err.message}`);
        }
    }

    async minimizeBrowserWindow() {
        if (this.config.chromeStartMinimized === false || !this.browser) return;
        try {
            await this.ensureBrowserAlive();
            const target = this.page?.target?.() || this.browser.target();
            if (!target) return;
            const client = await target.createCDPSession();
            const { windowId } = await client.send('Browser.getWindowForTarget', {
                targetId: target._targetId,
            });
            await client.send('Browser.setWindowBounds', {
                windowId,
                bounds: { windowState: 'minimized' },
            });
        } catch (err) {
            logger.warn(`Chrome minimize skipped — ${err.message}`);
        }
    }

    async warmupSession() {
        await this.ensureBrowserAlive();
        // Always hit walmart.com so buyer cookies / PX session are warm before
        // the first monitor pass (commercial "saved session" equivalent).
        await this.page.goto('https://www.walmart.com', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});

        if (this.authService) {
            const stillLoggedIn = await this.authService.isLoggedInPassive().catch(() => false);
            this.loggedIn = !!stillLoggedIn;
            if (!stillLoggedIn) {
                logger.error('Buyer session not logged in after warmup — sign in before drop');
            } else {
                logger.info('Buyer session verified and warm');
            }
        }

        await this.pinBuyerLocation().catch((err) => {
            logger.warn(`Location pin skipped — ${err.message}`);
        });
        await this.warmAccountPing().catch(() => {});

        // NOTE: the API-worker tab is created lazily (getApiWorkerPage) only if a
        // fetch is ever made without a monitor page — the batch monitor always
        // passes one, so we don't open that extra tab up front anymore.
        if ((this.config.monitorProxies || []).length) {
            // Proxy watchers carry all monitoring — this Chrome stays silent
            // (clean PerimeterX reputation) and only opens queues on drops.
            await this.prewarmQueuePage();
            logger.info('Session warmed — monitoring runs on proxies; this Chrome only opens queues (queue tab ready)');
            return;
        }
        // Never open more monitor tabs than we have items to check — with 1 item
        // we only need 1 worker page, not the full MONITOR_CONCURRENCY.
        const itemCount = (this.config.itemIds || []).length || 1;
        const concurrency = Math.min(Math.max(1, this.config.monitorConcurrency || 4), itemCount);
        await this.getOrCreateMonitorPages(concurrency);
        // Keep a spare tab already on walmart.com so a drop is just a navigation
        // (no browser.newPage() cost on the critical path).
        await this.prewarmQueuePage();
        logger.info(`Session warmed — ${concurrency} monitor page(s) + queue tab ready`);
    }

    async pinBuyerLocation() {
        const zip = String(this.config.zip || '').trim();
        if (!zip || !this.page || this.page.isClosed()) return;
        // Let Walmart set location cookies via their store-finder API — do not
        // overwrite locGuestData with a guessed format (that can break fulfillment).
        const ok = await this.page.evaluate(async (postal) => {
            try {
                const res = await fetch(
                    `https://www.walmart.com/store/finder/electrode/api/stores?singleLineAddr=${encodeURIComponent(postal)}&distance=25`,
                    { credentials: 'include', headers: { Accept: 'application/json' } },
                );
                return res.ok;
            } catch {
                return false;
            }
        }, zip);
        if (ok) {
            logger.info(`Buyer location warmed via store finder — ZIP ${zip}`);
        } else {
            logger.warn(`Buyer location pin skipped — store finder did not accept ZIP ${zip} (existing cookies kept)`);
        }
    }

    async warmAccountPing() {
        if (!this.page || this.page.isClosed() || !this.loggedIn) return;
        await this.page.evaluate(async () => {
            try {
                await fetch('https://www.walmart.com/account', {
                    credentials: 'include',
                    redirect: 'manual',
                });
            } catch {
                // ping is best-effort
            }
        });
        logger.info('Buyer account ping complete');
    }

    /**
     * Pre-open a spare tab sitting on walmart.com so opening the queue on a drop
     * only pays for a navigation, not page creation + a cold connection.
     */
    async prewarmQueuePage() {
        await this.ensureBrowserAlive();
        if (this.spareQueuePage && !this.spareQueuePage.isClosed()) {
            return this.spareQueuePage;
        }
        const page = await this.browser.newPage();
        await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
        await page.goto('https://www.walmart.com', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        this.spareQueuePage = page;
        return page;
    }

    /**
     * Hand off the pre-warmed queue tab (or create one if the spare is gone),
     * and kick off warming a fresh spare in the background for the next drop.
     */
    async acquireQueuePage() {
        await this.ensureBrowserAlive();
        let page = this.spareQueuePage;
        if (page && !page.isClosed()) {
            this.spareQueuePage = null;
        } else {
            page = await this.browser.newPage();
            await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
        }
        // Don't await — the next drop's spare warms while we drive this tab.
        this.prewarmQueuePage().catch(() => {});
        return page;
    }

    async ensurePageOnWalmart(page) {
        if (!page || page.isClosed()) return;
        const url = page.url() || '';
        if (url.includes('walmart.com') && !url.startsWith('chrome://')) return;
        await page.goto('https://www.walmart.com', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
    }

    async getApiWorkerPage() {
        await this.ensureBrowserAlive();
        if (this.apiWorkerPage && !this.apiWorkerPage.isClosed()) {
            await this.ensurePageOnWalmart(this.apiWorkerPage);
            return this.apiWorkerPage;
        }
        this.apiWorkerPage = await this.browser.newPage();
        await this.apiWorkerPage.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
        await this.apiWorkerPage.goto('https://www.walmart.com', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        return this.apiWorkerPage;
    }

    /**
     * Persistent page pool for stock monitoring. Reused across passes —
     * do not open/close per item. Each page runs page.evaluate(fetch) safely
     * (one evaluate at a time per page).
     */
    async getOrCreateMonitorPages(count) {
        await this.ensureBrowserAlive();
        const n = Math.max(1, count | 0);
        this.monitorPages = (this.monitorPages || []).filter(p => p && !p.isClosed());

        while (this.monitorPages.length < n) {
            const page = await this.browser.newPage();
            await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
            await page.goto('https://www.walmart.com', {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            }).catch(() => {});
            this.monitorPages.push(page);
        }

        const pages = this.monitorPages.slice(0, n);
        await Promise.all(pages.map(page => this.ensurePageOnWalmart(page)));
        return pages;
    }

    async getQueuePage() {
        await this.ensureBrowserAlive();
        if (!this.page.url().includes('walmart.com')) {
            await this.page.goto('https://www.walmart.com', {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            }).catch(() => {});
        }
        return this.page;
    }

    async ensureBrowserAlive() {
        if (!this.browser) {
            throw new Error('Browser is not connected');
        }
        try {
            await this.browser.pages();
        } catch {
            throw new Error('Browser is not connected');
        }
        if (!this.page || this.page.isClosed()) {
            const pages = await this.browser.pages();
            this.page = pages.find(p => p.url().includes('walmart.com')) || pages[0] || await this.browser.newPage();
        }
    }

    async shutdown() {
        if (this.apiWorkerPage) {
            await this.apiWorkerPage.close().catch(() => {});
            this.apiWorkerPage = null;
        }
        for (const page of this.monitorPages || []) {
            await page.close().catch(() => {});
        }
        this.monitorPages = [];
        if (this.spareQueuePage) {
            await this.spareQueuePage.close().catch(() => {});
            this.spareQueuePage = null;
        }
        if (!this.browser) return;

        await this.browser.disconnect();
        this.browser = null;
        this.page = null;

        if (this.config.keepChromeOpen !== false) {
            logger.info('Chrome left open — your Walmart login stays saved for next run');
        }
    }
}

module.exports = SessionService;
