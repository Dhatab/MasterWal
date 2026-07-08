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
        if (!this.page.url().includes('walmart.com')) {
            await this.page.goto('https://www.walmart.com', {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            }).catch(() => {});
        }
        await this.getApiWorkerPage();
        logger.info('Session warmed — Walmart API worker ready');
    }

    async getApiWorkerPage() {
        await this.ensureBrowserAlive();
        if (this.apiWorkerPage && !this.apiWorkerPage.isClosed()) {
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
