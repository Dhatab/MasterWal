const logger = require('../utils/logger');
const { delay } = require('../utils/retry');
const { buildProductUrl, detectGettingReadySignal, DROP_LIVE_TEXT_PATTERNS } = require('./walmartProduct');

const QUEUE_BUTTON_PATTERNS = [
    /join\s*(the\s*)?queue/i,
    /get\s*in\s*line/i,
    /join\s*waiting\s*room/i,
    /enter\s*queue/i,
    /join\s*now/i,
];

const ALREADY_IN_QUEUE_PATTERNS = [
    /you'?re in line/i,
    /you are in line/i,
    /in\s+the\s+waiting\s+room/i,
    /position\s+in\s+(line|queue)/i,
    /waiting\s+room/i,
];

function isQueuePageUrl(url) {
    const u = String(url || '');
    return /\/qp(\?|$|\/)/i.test(u) || /qpdata=/i.test(u) || /waitingRoom/i.test(u);
}

function normalizeWalmartUrl(url, itemId) {
    const raw = String(url || '').trim();
    if (!raw) return buildProductUrl(itemId);
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    if (raw.startsWith('/')) return `https://www.walmart.com${raw}`;
    if (raw.startsWith('qp?') || raw.startsWith('qp/')) return `https://www.walmart.com/${raw}`;
    return buildProductUrl(itemId);
}

class WalmartQueueService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this._queueInFlight = new Set();
        this._openedItems = new Set();
        this._openPages = new Map();
    }

    isIdle() {
        return this._queueInFlight.size === 0;
    }

    formatItem(itemId) {
        const key = String(itemId);
        const label = this.config.itemLabels?.[key];
        return label ? `${key} (${label})` : key;
    }

    async getPageUrl(page, fallback = '') {
        try {
            return page.url() || fallback;
        } catch {
            return fallback;
        }
    }

    async getPageHtml(page) {
        try {
            return await page.content();
        } catch {
            return '';
        }
    }

    async pageHasJoinButton(page) {
        return page.evaluate((patterns) => {
            const regexes = patterns.map(p => new RegExp(p.source, p.flags));
            const candidates = [
                ...document.querySelectorAll('button, a[role="button"], [data-automation-id]'),
            ];
            for (const el of candidates) {
                if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
                const text = (el.innerText || el.textContent || '').trim();
                const aria = el.getAttribute('aria-label') || '';
                const testId = el.getAttribute('data-automation-id') || '';
                const haystack = `${text} ${aria} ${testId}`;
                if (regexes.some(rx => rx.test(haystack))) return true;
            }
            return false;
        }, QUEUE_BUTTON_PATTERNS.map(rx => ({ source: rx.source, flags: rx.flags }))).catch(() => false);
    }

    async pageLooksAlreadyInQueue(page) {
        return page.evaluate((patterns) => {
            const body = (document.body?.innerText || document.body?.textContent || '').slice(0, 8000);
            return patterns.some(p => new RegExp(p.source, p.flags).test(body));
        }, ALREADY_IN_QUEUE_PATTERNS.map(rx => ({ source: rx.source, flags: rx.flags }))).catch(() => false);
    }

    async findAndClickQueueButton(page) {
        return page.evaluate((patterns) => {
            const regexes = patterns.map(p => new RegExp(p.source, p.flags));

            const candidates = [
                ...document.querySelectorAll('button, a[role="button"], [data-automation-id]'),
            ];

            for (const el of candidates) {
                const text = (el.innerText || el.textContent || '').trim();
                const aria = el.getAttribute('aria-label') || '';
                const testId = el.getAttribute('data-automation-id') || '';
                const haystack = `${text} ${aria} ${testId}`;
                if (!regexes.some(rx => rx.test(haystack))) continue;
                if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
                el.click();
                return { clicked: true, label: text || aria || testId };
            }

            return { clicked: false };
        }, QUEUE_BUTTON_PATTERNS.map(rx => ({ source: rx.source, flags: rx.flags })));
    }

    /**
     * Soft-block / not-ready product page: keep reloading until /qp, join UI, or window expires.
     * NEVER refresh once on /qp waiting room — that would kick the user out of line.
     */
    async refreshUntilQueueReady(page, itemId, productUrl) {
        const intervalMs = Math.max(500, this.config.queueReadyRefreshIntervalMs || 1500);
        const windowMs = Math.max(intervalMs, this.config.queueReadyRefreshWindowMs || 75000);
        const deadline = Date.now() + windowMs;
        let attempt = 0;

        while (Date.now() < deadline) {
            if (this.config._shuttingDown) {
                return { ready: false, reason: 'shutdown', attempt };
            }

            const currentUrl = await this.getPageUrl(page, productUrl);
            if (isQueuePageUrl(currentUrl)) {
                if (attempt > 0) {
                    logger.warn(`[QUEUE] Queue page reached for ${this.formatItem(itemId)} after ${attempt} refresh(es)`);
                }
                return { ready: true, reason: 'queue_page', url: currentUrl, attempt };
            }

            const html = await this.getPageHtml(page);
            const softBlock = detectGettingReadySignal(html);
            const hasJoin = await this.pageHasJoinButton(page);
            const alreadyIn = await this.pageLooksAlreadyInQueue(page);

            if (alreadyIn && !softBlock) {
                logger.warn(`[QUEUE] Already in line UI for ${this.formatItem(itemId)} — stopping refresh`);
                return { ready: true, reason: 'already_in_queue', url: currentUrl, attempt };
            }

            if (hasJoin && !softBlock) {
                if (attempt > 0) {
                    logger.warn(`[QUEUE] Queue page reached for ${this.formatItem(itemId)} — join button visible`);
                }
                return { ready: true, reason: 'join_button', url: currentUrl, attempt };
            }

            // Soft-block OR no queue UI yet → reload product URL
            attempt += 1;
            if (softBlock) {
                logger.warn(`Item not ready — refreshing… (${this.formatItem(itemId)} attempt ${attempt})`);
            } else {
                logger.warn(`Refreshing product (attempt ${attempt}) — waiting for queue… (${this.formatItem(itemId)})`);
            }

            try {
                // Prefer goto product URL so we don't stick on a dead soft-block document
                await page.goto(productUrl, {
                    waitUntil: 'domcontentloaded',
                    timeout: this.config.timeout,
                });
            } catch (err) {
                logger.info(`[QUEUE] Refresh navigation issue for ${this.formatItem(itemId)}: ${err.message}`);
                try {
                    await page.reload({ waitUntil: 'domcontentloaded', timeout: this.config.timeout });
                } catch {
                    // keep trying until window expires
                }
            }

            await delay(intervalMs);
        }

        const finalUrl = await this.getPageUrl(page, productUrl);
        if (isQueuePageUrl(finalUrl)) {
            logger.warn(`[QUEUE] Queue page reached for ${this.formatItem(itemId)}`);
            return { ready: true, reason: 'queue_page', url: finalUrl, attempt };
        }

        logger.warn(`[QUEUE] Ready-refresh window ended for ${this.formatItem(itemId)} after ${attempt} attempt(s) — leaving tab open`);
        return { ready: false, reason: 'timeout', url: finalUrl, attempt };
    }

    async bringExistingQueueToFront(itemId) {
        const key = String(itemId);
        const existing = this._openPages.get(key);
        if (!existing) return null;

        try {
            if (existing.isClosed?.()) {
                this._openPages.delete(key);
                return null;
            }
            const currentUrl = existing.url?.() || '';
            if (isQueuePageUrl(currentUrl)) {
                await this.session.restoreBrowserWindow(existing);
                logger.warn(`[QUEUE] Already in waiting room for ${this.formatItem(itemId)} — leaving tab alone`);
                return { opened: true, url: currentUrl, queueClicked: false, alreadyOnQueue: true };
            }
        } catch {
            this._openPages.delete(key);
        }
        return null;
    }

    /**
     * Open product ASAP on drop. Prefer known /qp URL; else /ip/{id} with aggressive
     * reload loop through "getting this item ready" traffic soft-blocks until queue UI.
     * Queue / getting-ready / waiting-room signals bypass max price + 3P (handled upstream).
     *
     * @param {string} itemId
     * @param {{ queueUrl?: string|null, reason?: string|null }} [opts]
     */
    async openProductForQueue(itemId, opts = {}) {
        const key = String(itemId);
        if (this._openedItems.has(key)) {
            const existing = await this.bringExistingQueueToFront(itemId);
            if (existing) return existing;
            return { opened: true, reason: 'already_opened' };
        }
        if (this._queueInFlight.has(key)) {
            return { opened: false, reason: 'already_opening' };
        }

        this._queueInFlight.add(key);
        let page = null;
        try {
            await this.session.ensureBrowserAlive();

            const preferred = normalizeWalmartUrl(opts.queueUrl, itemId);
            const goDirectToQueue = isQueuePageUrl(preferred);
            const productUrl = buildProductUrl(itemId);
            const url = goDirectToQueue ? preferred : productUrl;

            // Reuse a pre-warmed tab (already on walmart.com) — no page-creation
            // cost on the critical path.
            page = await this.session.acquireQueuePage();

            logger.warn(`[QUEUE] Opening ${this.formatItem(itemId)} — ${url}`);

            // NOTE: Puppeteer only supports load/domcontentloaded/networkidle0/networkidle2
            // for waitUntil — 'commit' is Playwright-only and throws here. domcontentloaded
            // is the fastest reliable option and gets us onto /qp quickly.
            await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            });

            // Bring Chrome to front once on open
            await this.session.restoreBrowserWindow(page);

            let landedUrl = await this.getPageUrl(page, url);

            // Already on /qp waiting room — do NOT click/refresh; leave user in line
            if (isQueuePageUrl(landedUrl)) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Waiting room open for ${this.formatItem(itemId)} — staying in line (no refresh)`);
                return { opened: true, url: landedUrl, queueClicked: false, waitingRoom: true };
            }

            // Navigated to a qp URL but landed elsewhere (login/home) — leave tab, don't click-loop
            if (goDirectToQueue) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Opened queue URL for ${this.formatItem(itemId)} but landed on ${landedUrl} — leaving tab (no refresh)`);
                return { opened: true, url: landedUrl, queueClicked: false, waitingRoom: false };
            }

            // Product page path: soft-block / drop-queue with no UI yet → refresh until /qp or join.
            // Plain walmart_in_stock without soft-block does NOT spam-refresh (ATC may be enough).
            const html = await this.getPageHtml(page);
            const softBlock = detectGettingReadySignal(html);
            const hasJoin = await this.pageHasJoinButton(page);
            const dropReason = String(opts.reason || '');
            const expectQueue = softBlock
                || dropReason === 'getting_ready'
                || dropReason === 'queue_detected'
                || dropReason === 'queue_redirect';

            if (expectQueue && (softBlock || !hasJoin)) {
                if (softBlock) {
                    logger.warn(`Item not ready — refreshing… (${this.formatItem(itemId)})`);
                }
                const refreshResult = await this.refreshUntilQueueReady(page, itemId, productUrl);
                landedUrl = refreshResult.url || await this.getPageUrl(page, productUrl);

                if (isQueuePageUrl(landedUrl)) {
                    this._openedItems.add(key);
                    this._openPages.set(key, page);
                    logger.warn(`[QUEUE] Queue page reached for ${this.formatItem(itemId)} — staying in line (no further refresh)`);
                    return {
                        opened: true,
                        url: landedUrl,
                        queueClicked: false,
                        waitingRoom: true,
                        refreshed: refreshResult.attempt || 0,
                    };
                }

                if (refreshResult.reason === 'already_in_queue') {
                    this._openedItems.add(key);
                    this._openPages.set(key, page);
                    logger.warn(`[QUEUE] Already in queue for ${this.formatItem(itemId)} — leaving alone`);
                    return {
                        opened: true,
                        url: landedUrl,
                        queueClicked: false,
                        alreadyInQueue: true,
                        refreshed: refreshResult.attempt || 0,
                    };
                }
            } else if (hasJoin) {
                // Join button already present — short settle then click
                const settleMs = this.config.queuePageSettleMs || 800;
                await Promise.race([
                    page.waitForFunction(() => {
                        const patterns = [
                            /join\s*(the\s*)?queue/i,
                            /get\s*in\s*line/i,
                            /join\s*waiting\s*room/i,
                            /enter\s*queue/i,
                            /join\s*now/i,
                        ];
                        const candidates = [
                            ...document.querySelectorAll('button, a[role="button"], [data-automation-id]'),
                        ];
                        for (const el of candidates) {
                            if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
                            const text = (el.innerText || el.textContent || '').trim();
                            const aria = el.getAttribute('aria-label') || '';
                            const testId = el.getAttribute('data-automation-id') || '';
                            const haystack = `${text} ${aria} ${testId}`;
                            if (patterns.some((rx) => rx.test(haystack))) return true;
                        }
                        return false;
                    }, { timeout: settleMs }).catch(() => null),
                    delay(settleMs),
                ]);
                landedUrl = await this.getPageUrl(page, landedUrl);
                if (isQueuePageUrl(landedUrl)) {
                    this._openedItems.add(key);
                    this._openPages.set(key, page);
                    logger.warn(`[QUEUE] Waiting room open for ${this.formatItem(itemId)} — staying in line (no refresh)`);
                    return { opened: true, url: landedUrl, queueClicked: false, waitingRoom: true };
                }
            }

            // If already in queue UI, do not click again
            if (await this.pageLooksAlreadyInQueue(page)) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Already in queue for ${this.formatItem(itemId)} — leaving alone`);
                return { opened: true, url: landedUrl, queueClicked: false, alreadyInQueue: true };
            }

            const clickResult = await this.findAndClickQueueButton(page);
            this._openedItems.add(key);
            this._openPages.set(key, page);

            // After click, if we landed on /qp, stop — never refresh waiting room
            const afterClickUrl = await this.getPageUrl(page, landedUrl);
            if (isQueuePageUrl(afterClickUrl)) {
                logger.warn(`[QUEUE] Queue page reached for ${this.formatItem(itemId)} after join click`);
                return {
                    opened: true,
                    url: afterClickUrl,
                    queueClicked: !!clickResult.clicked,
                    buttonLabel: clickResult.label,
                    waitingRoom: true,
                };
            }

            if (clickResult.clicked) {
                logger.warn(`[QUEUE] Clicked "${clickResult.label}" for ${this.formatItem(itemId)}`);
                return { opened: true, url: afterClickUrl, queueClicked: true, buttonLabel: clickResult.label };
            }

            logger.warn(`[QUEUE] Product page open for ${this.formatItem(itemId)} — join queue manually if shown`);
            return { opened: true, url: afterClickUrl, queueClicked: false };
        } catch (error) {
            // Close the tab we acquired so repeated failures can't pile up
            // hundreds of abandoned walmart.com pages.
            if (page) {
                await page.close().catch(() => {});
            }
            logger.error(`[QUEUE] Failed for ${this.formatItem(itemId)} — ${error.message}`, { error: error.message });
            return { opened: false, error: error.message };
        } finally {
            this._queueInFlight.delete(key);
        }
    }

    resetItem(itemId) {
        const key = String(itemId);
        this._openedItems.delete(key);
        this._openPages.delete(key);
    }
}

module.exports = WalmartQueueService;
module.exports.isQueuePageUrl = isQueuePageUrl;
module.exports.QUEUE_BUTTON_PATTERNS = QUEUE_BUTTON_PATTERNS;
module.exports.DROP_LIVE_TEXT_PATTERNS = DROP_LIVE_TEXT_PATTERNS;
