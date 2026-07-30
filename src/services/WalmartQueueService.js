const logger = require('../utils/logger');
const { delay } = require('../utils/retry');
const {
    buildProductUrl,
    detectGettingReadySignal,
    detectAlreadyInLineSignal,
    DROP_LIVE_TEXT_PATTERNS,
} = require('./walmartProduct');

const QUEUE_BUTTON_PATTERNS = [
    /join\s*(the\s*)?queue/i,
    /get\s*in\s*line/i,
    /join\s*waiting\s*room/i,
    /enter\s*queue/i,
    /join\s*now/i,
];

// Keep these TIGHT — bare "waiting room" appears in getting-ready / marketing
// copy and would false-lock items as in-line before we actually join.
const ALREADY_IN_QUEUE_PATTERNS = [
    /you'?re in line/i,
    /you are in line/i,
    /you'?re\s+in\s+the\s+waiting\s+room/i,
    /you are\s+in\s+the\s+waiting\s+room/i,
    /position\s+in\s+(line|queue)/i,
];

// PerimeterX human challenge. Reloading this page makes the block WORSE — the
// only way through is the user solving it by hand.
function isPressAndHold(html) {
    const h = String(html || '');
    return /robot or human/i.test(h)
        || /press\s*(&|and)\s*hold/i.test(h)
        || /px-captcha/i.test(h);
}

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

    // Fire-and-forget Discord ping — a Press & Hold on a queue tab needs YOU,
    // fast. One clean manual solve keeps the spot; auto-refresh would lose it.
    notifyChallenge(itemId) {
        const hook = this.config.discordWebhook;
        if (!hook || hook.includes('...')) return;
        const content = `MasterWal: **PRESS & HOLD CHALLENGE** — ${this.formatItem(itemId)}\nOpen Chrome and solve it NOW to keep your queue spot. The bot is leaving the tab alone.`;
        fetch(hook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content }),
        }).catch(() => {});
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
        }, QUEUE_BUTTON_PATTERNS.map(rx => ({ source: rx.source, flags: rx.flags })))
            // Page can navigate mid-evaluate (detached frame) — treat as no click,
            // never let it crash the whole queue-open flow.
            .catch(() => ({ clicked: false }));
    }

    /**
     * The /qp waiting room is a JS app — landing on the URL is NOT the same as
     * being in line. Wait for it to actually render; if it comes up blank (or on
     * a "hold on a moment" interstitial), do a few SPACED reloads — a blank page
     * means we're not in line yet, so reloading is safe there. If the PerimeterX
     * "Press & Hold" challenge shows up, stop touching the tab entirely.
     */
    async waitForQueueRender(page, itemId) {
        const waitMs = Math.max(1000, this.config.queueRenderWaitMs || 6000);
        const maxReloads = Math.max(0, this.config.queueRenderMaxReloads ?? 2);

        for (let round = 0; ; round++) {
            // Wait for real page content (the qp app renders text once it's live).
            const rendered = await page.waitForFunction(() => {
                const t = (document.body?.innerText || '').trim();
                return t.length > 40;
            }, { timeout: waitMs, polling: 250 }).then(() => true).catch(() => false);

            const html = await this.getPageHtml(page);

            if (isPressAndHold(html)) {
                logger.error(`[QUEUE] PRESS & HOLD challenge on ${this.formatItem(itemId)} — solve it manually in Chrome (auto-refreshing would make it worse)`);
                this.notifyChallenge(itemId);
                return { rendered: false, challenge: true };
            }

            // "Hold on a moment" interstitial counts as not-rendered → spaced reload.
            const holdOn = /hold on a moment/i.test(html);
            if (rendered && !holdOn) {
                return { rendered: true, reloads: round };
            }

            if (round >= maxReloads) {
                logger.warn(`[QUEUE] Waiting room for ${this.formatItem(itemId)} still ${holdOn ? '"hold on a moment"' : 'blank'} after ${round} reload(s) — check the tab and refresh manually if needed`);
                return { rendered: false, reloads: round };
            }

            logger.warn(`[QUEUE] Waiting room ${holdOn ? 'interstitial' : 'blank'} for ${this.formatItem(itemId)} — reloading to re-enter line (${round + 1}/${maxReloads})`);
            // Spaced + jittered so this never looks like hammering.
            await delay(2000 + Math.round(Math.random() * 1500));
            await page.reload({ waitUntil: 'domcontentloaded', timeout: this.config.timeout }).catch(() => {});
        }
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

            // PerimeterX human challenge — reloading it digs the hole deeper.
            // Leave the tab alone and tell the user to solve it by hand.
            if (isPressAndHold(html)) {
                logger.error(`[QUEUE] PRESS & HOLD challenge on ${this.formatItem(itemId)} — solve it manually in Chrome (stopping auto-refresh)`);
                this.notifyChallenge(itemId);
                return { ready: false, reason: 'px_challenge', url: currentUrl, attempt };
            }

            // Already in line MUST win over "getting ready" — those phrases can
            // overlap in page HTML, and refreshing an in-line page loses the spot.
            const alreadyIn = detectAlreadyInLineSignal(html) || await this.pageLooksAlreadyInQueue(page);
            if (alreadyIn) {
                logger.warn(`[QUEUE] Already in line for ${this.formatItem(itemId)} — stopping refresh (leaving tab alone)`);
                return { ready: true, reason: 'already_in_queue', url: currentUrl, attempt };
            }

            const softBlock = detectGettingReadySignal(html);
            const hasJoin = await this.pageHasJoinButton(page);

            if (hasJoin && !softBlock) {
                if (attempt > 0) {
                    logger.warn(`[QUEUE] Queue page reached for ${this.formatItem(itemId)} — join button visible`);
                }
                return { ready: true, reason: 'join_button', url: currentUrl, attempt };
            }

            // Getting-ready soft-block OR no queue UI yet → reload product URL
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
                this._openedItems.delete(key);
                return null;
            }
            const currentUrl = existing.url?.() || '';
            if (isQueuePageUrl(currentUrl)) {
                await this.session.restoreBrowserWindow(existing);
                // NEVER claim in-line from URL alone — blank /qp must still render.
                return this.finalizeWaitingRoom(existing, itemId, { alreadyOnQueue: true });
            }
        } catch {
            this._openPages.delete(key);
            this._openedItems.delete(key);
        }
        return null;
    }

    /** Confirm /qp actually rendered; once in line we never touch the tab again. */
    async finalizeWaitingRoom(page, itemId, extra = {}) {
        const key = String(itemId);
        this._openedItems.add(key);
        this._openPages.set(key, page);
        const render = await this.waitForQueueRender(page, itemId);
        const url = await this.getPageUrl(page, '');
        if (render.rendered) {
            logger.warn(`[QUEUE] Waiting room open for ${this.formatItem(itemId)} — IN LINE${render.reloads ? ` (after ${render.reloads} reload(s))` : ''} — done for this item (no further action)`);
        } else if (!render.challenge) {
            logger.warn(`[QUEUE] Waiting room tab open for ${this.formatItem(itemId)} but page didn't render — refresh it manually if needed`);
        }
        // Put render flags LAST so callers can't overwrite inLine/waitingRoom via extra.
        return {
            opened: true,
            url,
            queueClicked: !!extra.queueClicked,
            buttonLabel: extra.buttonLabel,
            upgraded: !!extra.upgraded,
            alreadyOnQueue: !!extra.alreadyOnQueue,
            refreshed: extra.refreshed,
            waitingRoom: !!render.rendered,
            inLine: !!render.rendered,
            challenge: !!render.challenge,
        };
    }

    /**
     * Tab already open on product page — navigate it to a real /qp URL when
     * monitoring later discovers one (upgrade path).
     */
    async upgradeExistingTabToQueue(itemId, queueUrl) {
        const key = String(itemId);
        let page = this._openPages.get(key);
        if (page?.isClosed?.()) {
            this._openPages.delete(key);
            page = null;
        }

        this._queueInFlight.add(key);
        try {
            await this.session.ensureBrowserAlive();
            if (!page) {
                page = await this.session.acquireQueuePage();
            }

            logger.warn(`[QUEUE] Upgrading ${this.formatItem(itemId)} to waiting room — ${queueUrl}`);
            await page.goto(queueUrl, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            });
            await this.session.restoreBrowserWindow(page);

            const landedUrl = await this.getPageUrl(page, queueUrl);
            if (isQueuePageUrl(landedUrl)) {
                return this.finalizeWaitingRoom(page, itemId, { upgraded: true });
            }

            this._openedItems.add(key);
            this._openPages.set(key, page);
            logger.warn(`[QUEUE] Upgrade for ${this.formatItem(itemId)} landed on ${landedUrl} — leaving tab`);
            return { opened: true, url: landedUrl, waitingRoom: false, inLine: false, upgraded: true };
        } catch (error) {
            // Keep tab tracked if we still have it — don't let MasterWal resetItem orphan it.
            if (page && !page.isClosed?.()) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.error(`[QUEUE] Upgrade failed for ${this.formatItem(itemId)} — ${error.message} (tab left open)`);
                return { opened: true, url: await this.getPageUrl(page, queueUrl), waitingRoom: false, inLine: false, upgraded: true, error: error.message };
            }
            logger.error(`[QUEUE] Upgrade failed for ${this.formatItem(itemId)} — ${error.message}`);
            return { opened: false, error: error.message };
        } finally {
            this._queueInFlight.delete(key);
        }
    }

    /**
     * Open a NEW tab on the shared signed-in Chrome for this drop.
     * Prefer known /qp URL; else /ip/{id} and refresh through "getting ready"
     * until join UI / waiting room. Once IN LINE — stop. Bot job is done for that item.
     *
     * @param {string} itemId
     * @param {{ queueUrl?: string|null, reason?: string|null }} [opts]
     */
    async openProductForQueue(itemId, opts = {}) {
        const key = String(itemId);
        const preferred = normalizeWalmartUrl(opts.queueUrl, itemId);
        const goDirectToQueue = isQueuePageUrl(preferred);

        if (this._queueInFlight.has(key)) {
            // In-flight open — tell caller to leave tracking alone (don't resetItem).
            return { opened: false, reason: 'already_opening', inFlight: true };
        }

        if (this._openedItems.has(key)) {
            const existing = await this.bringExistingQueueToFront(itemId);
            if (existing) return existing; // on /qp — finalizeWaitingRoom decides inLine
            // Product tab open but not in queue yet — upgrade when we have a real /qp
            if (goDirectToQueue) {
                return this.upgradeExistingTabToQueue(itemId, preferred);
            }
            // Tab still tracked (on product page) — wait for a later /qp upgrade.
            // If bringExisting cleared a closed tab, fall through and open a fresh one.
            if (this._openedItems.has(key)) {
                return { opened: true, reason: 'already_opened', inLine: false, waitingRoom: false };
            }
        }

        this._queueInFlight.add(key);
        let page = null;
        try {
            await this.session.ensureBrowserAlive();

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

            // Already on /qp waiting room — verify it actually RENDERED before
            // declaring success (a blank qp page means we're NOT in line).
            if (isQueuePageUrl(landedUrl)) {
                return this.finalizeWaitingRoom(page, itemId);
            }

            // Navigated to a qp URL but landed elsewhere (login/home) — leave tab, don't click-loop
            if (goDirectToQueue) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Opened queue URL for ${this.formatItem(itemId)} but landed on ${landedUrl} — leaving tab (no refresh)`);
                return { opened: true, url: landedUrl, queueClicked: false, waitingRoom: false, inLine: false };
            }

            // Product page path
            const html = await this.getPageHtml(page);

            // Already in line on the product page — STOP. Never refresh.
            if (detectAlreadyInLineSignal(html) || await this.pageLooksAlreadyInQueue(page)) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Already in queue for ${this.formatItem(itemId)} — leaving alone (done for this item)`);
                return { opened: true, url: landedUrl, queueClicked: false, alreadyInQueue: true, inLine: true };
            }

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

                if (refreshResult.reason === 'px_challenge') {
                    this._openedItems.add(key);
                    this._openPages.set(key, page);
                    return {
                        opened: true,
                        url: landedUrl,
                        waitingRoom: false,
                        inLine: false,
                        challenge: true,
                        refreshed: refreshResult.attempt || 0,
                    };
                }

                if (isQueuePageUrl(landedUrl)) {
                    return this.finalizeWaitingRoom(page, itemId, { refreshed: refreshResult.attempt || 0 });
                }

                if (refreshResult.reason === 'already_in_queue') {
                    this._openedItems.add(key);
                    this._openPages.set(key, page);
                    logger.warn(`[QUEUE] Already in queue for ${this.formatItem(itemId)} — leaving alone (done for this item)`);
                    return {
                        opened: true,
                        url: landedUrl,
                        queueClicked: false,
                        alreadyInQueue: true,
                        inLine: true,
                        refreshed: refreshResult.attempt || 0,
                    };
                }

                // Refresh window ended without queue — leave product tab open so a
                // later /qp signal can upgrade it. Not locked as "in line".
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Still waiting for queue UI on ${this.formatItem(itemId)} — tab left open for upgrade`);
                return {
                    opened: true,
                    url: landedUrl,
                    waitingRoom: false,
                    inLine: false,
                    refreshed: refreshResult.attempt || 0,
                };
            }

            if (hasJoin) {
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
                    return this.finalizeWaitingRoom(page, itemId);
                }
            }

            // Re-check in-line before clicking
            if (detectAlreadyInLineSignal(await this.getPageHtml(page)) || await this.pageLooksAlreadyInQueue(page)) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Already in queue for ${this.formatItem(itemId)} — leaving alone (done for this item)`);
                return { opened: true, url: landedUrl, queueClicked: false, alreadyInQueue: true, inLine: true };
            }

            const clickResult = await this.findAndClickQueueButton(page);
            this._openedItems.add(key);
            this._openPages.set(key, page);

            // Give the join click a moment to navigate to /qp
            if (clickResult.clicked) {
                await Promise.race([
                    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => null),
                    delay(Math.max(800, this.config.queuePageSettleMs || 800)),
                ]);
            }

            const afterClickUrl = await this.getPageUrl(page, landedUrl);
            if (isQueuePageUrl(afterClickUrl)) {
                const result = await this.finalizeWaitingRoom(page, itemId, {
                    queueClicked: !!clickResult.clicked,
                    buttonLabel: clickResult.label,
                });
                return result;
            }

            // Click may have put us in-line without a /qp URL change
            if (detectAlreadyInLineSignal(await this.getPageHtml(page)) || await this.pageLooksAlreadyInQueue(page)) {
                logger.warn(`[QUEUE] In line after join click for ${this.formatItem(itemId)} — leaving alone (done for this item)`);
                return {
                    opened: true,
                    url: afterClickUrl,
                    queueClicked: !!clickResult.clicked,
                    buttonLabel: clickResult.label,
                    alreadyInQueue: true,
                    inLine: true,
                };
            }

            if (clickResult.clicked) {
                logger.warn(`[QUEUE] Clicked "${clickResult.label}" for ${this.formatItem(itemId)} — tab open (not confirmed in line yet)`);
                return {
                    opened: true,
                    url: afterClickUrl,
                    queueClicked: true,
                    buttonLabel: clickResult.label,
                    inLine: false,
                    waitingRoom: false,
                };
            }

            logger.warn(`[QUEUE] Product page open for ${this.formatItem(itemId)} — join queue manually if shown`);
            return { opened: true, url: afterClickUrl, queueClicked: false, inLine: false, waitingRoom: false };
        } catch (error) {
            // Close the tab we acquired so repeated failures can't pile up
            // abandoned walmart.com pages — but NEVER close a tab that made it
            // onto a queue/product page (closing it would lose the user's spot).
            const lastUrl = page ? await this.getPageUrl(page, '') : '';
            if (page && !isQueuePageUrl(lastUrl) && !/\/ip\//i.test(lastUrl)) {
                await page.close().catch(() => {});
            } else if (page) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Error for ${this.formatItem(itemId)} but tab is on ${lastUrl} — leaving it open`);
            }
            logger.error(`[QUEUE] Failed for ${this.formatItem(itemId)} — ${error.message}`, { error: error.message });
            return { opened: false, error: error.message };
        } finally {
            this._queueInFlight.delete(key);
        }
    }

    isInLine(itemId) {
        const key = String(itemId);
        const page = this._openPages.get(key);
        if (!page || page.isClosed?.()) return false;
        try {
            return isQueuePageUrl(page.url?.() || '');
        } catch {
            return false;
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
