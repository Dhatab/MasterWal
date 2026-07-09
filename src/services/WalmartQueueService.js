const logger = require('../utils/logger');
const { delay } = require('../utils/retry');
const { buildProductUrl } = require('./walmartProduct');

const QUEUE_BUTTON_PATTERNS = [
    /join\s*(the\s*)?queue/i,
    /get\s*in\s*line/i,
    /join\s*waiting\s*room/i,
    /enter\s*queue/i,
    /join\s*now/i,
];

class WalmartQueueService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this._queueInFlight = new Set();
        this._openedItems = new Set();
    }

    isIdle() {
        return this._queueInFlight.size === 0;
    }

    formatItem(itemId) {
        const key = String(itemId);
        const label = this.config.itemLabels?.[key];
        return label ? `${key} (${label})` : key;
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

    async openProductForQueue(itemId) {
        const key = String(itemId);
        if (this._openedItems.has(key)) {
            return { opened: true, reason: 'already_opened' };
        }
        if (this._queueInFlight.has(key)) {
            return { opened: false, reason: 'already_opening' };
        }

        this._queueInFlight.add(key);
        let page = null;
        try {
            await this.session.ensureBrowserAlive();
            page = await this.session.browser.newPage();
            const url = buildProductUrl(itemId);

            logger.warn(`[QUEUE] Opening ${this.formatItem(itemId)} — ${url}`);

            await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            });

            await this.session.restoreBrowserWindow(page);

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

            const clickResult = await this.findAndClickQueueButton(page);
            this._openedItems.add(key);

            if (clickResult.clicked) {
                logger.warn(`[QUEUE] Clicked "${clickResult.label}" for ${this.formatItem(itemId)}`);
                return { opened: true, url, queueClicked: true, buttonLabel: clickResult.label };
            }

            logger.warn(`[QUEUE] Product page open for ${this.formatItem(itemId)} — join queue manually if shown`);
            return { opened: true, url, queueClicked: false };
        } catch (error) {
            logger.error(`[QUEUE] Failed for ${this.formatItem(itemId)}`, { error: error.message });
            return { opened: false, error: error.message };
        } finally {
            this._queueInFlight.delete(key);
        }
    }

    resetItem(itemId) {
        this._openedItems.delete(String(itemId));
    }
}

module.exports = WalmartQueueService;
