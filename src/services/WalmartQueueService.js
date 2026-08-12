const logger = require('../utils/logger');
const { delay } = require('../utils/retry');
const {
    buildProductUrl,
    detectGettingReadySignal,
    detectAlreadyInLineSignal,
    DROP_LIVE_TEXT_PATTERNS,
} = require('./walmartProduct');
const {
    extractQpData,
    resolveIssueTicketUrl,
    isTicketErrorPayload,
    pickTicketWaitingRoomUrl,
    queueIdentity,
    isQueuePageUrl,
} = require('./walmartQueueData');

const QUEUE_BUTTON_PATTERNS = [
    /join\s*(the\s*)?queue/i,
    /get\s*in\s*line/i,
    /join\s*waiting\s*room/i,
    /enter\s*queue/i,
    /join\s*now/i,
];

// Visible-text only. Keep TIGHT — bundled JS and marketing copy must never lock.
const ALREADY_IN_QUEUE_PATTERNS = [
    /you'?re in line/i,
    /you are in line/i,
    /you'?re\s+in\s+the\s+waiting\s+room/i,
    /you are\s+in\s+the\s+waiting\s+room/i,
    /position\s+in\s+(line|queue)/i,
    /your\s+place\s+in\s+(line|queue)/i,
    /your\s+position\s+in\s+(line|queue)/i,
    /your\s+spot\s+in\s+(line|queue)/i,
    /\d+\s+people\s+ahead/i,
    /you'?re\s+#\s*\d+/i,
];

const HOLD_ON_PATTERNS = [
    /hold on a moment/i,
    /hang on[,.]?\s*(we'?ll|will)?\s*(get you in|be right)/i,
    /will get you in (a|the) moment/i,
];

function looksHoldOn(text) {
    const t = String(text || '');
    return HOLD_ON_PATTERNS.some((rx) => rx.test(t));
}

function looksInLine(text) {
    const t = String(text || '');
    return ALREADY_IN_QUEUE_PATTERNS.some((rx) => rx.test(t)) || detectAlreadyInLineSignal(t);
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
        this._inLineItems = new Set();
        this._leaveAlone = new Set();
        this._queueIdentity = new Map();
        this._challengeNotified = new Set();
        this._broughtToFront = new Set();
    }

    isIdle() {
        return this._queueInFlight.size === 0;
    }

    formatItem(itemId) {
        const key = String(itemId);
        const label = this.config.itemLabels?.[key];
        return label ? `${key} (${label})` : key;
    }

    hasOpenTab(itemId) {
        const key = String(itemId);
        const page = this._openPages.get(key);
        return !!(page && !page.isClosed?.());
    }

    isOnQueuePage(itemId) {
        const key = String(itemId);
        const page = this._openPages.get(key);
        if (!page || page.isClosed?.()) return false;
        try {
            return isQueuePageUrl(page.url?.() || '');
        } catch {
            return false;
        }
    }

    isNewQueueIdentity(itemId, url, qpData) {
        const next = queueIdentity(qpData, url);
        if (!next) return false;
        const prev = this._queueIdentity.get(String(itemId));
        return !prev || prev !== next;
    }

    rememberIdentity(itemId, url, qpData) {
        if (!isQueuePageUrl(url)) return;
        const id = queueIdentity(qpData, url);
        if (id) this._queueIdentity.set(String(itemId), id);
    }

    async bringToFrontOnce(itemId, page) {
        const key = String(itemId);
        if (this._broughtToFront.has(key)) return;
        this._broughtToFront.add(key);
        await this.session.restoreBrowserWindow(page);
    }

    // Fire-and-forget Discord ping — a Press & Hold on a queue tab needs YOU,
    // fast. One clean manual solve keeps the spot; auto-refresh would lose it.
    notifyChallenge(itemId) {
        const key = String(itemId);
        if (this._challengeNotified.has(key)) return;
        this._challengeNotified.add(key);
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

    async getVisibleText(page) {
        return page.evaluate(() => (
            document.body?.innerText || document.body?.textContent || ''
        ).slice(0, 8000)).catch(() => '');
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
    async pageHasPxChallenge(page) {
        return page.evaluate(() => {
            const body = (document.body?.innerText || document.body?.textContent || '');
            if (/robot or human/i.test(body) || /press\s*(&|and)\s*hold/i.test(body)) return true;
            const el = document.querySelector('#px-captcha, .px-captcha, iframe[src*="captcha"]');
            if (!el) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') return false;
            return el.getClientRects().length > 0;
        }).catch(() => false);
    }

    async peekQueueState(page, itemId) {
        const body = await this.getVisibleText(page);
        if (await this.pageHasPxChallenge(page)) {
            this.notifyChallenge(itemId);
            return { inLine: false, challenge: true, holdOn: false, blank: false, phase: 'challenge' };
        }
        if (looksInLine(body) || await this.pageLooksAlreadyInQueue(page)) {
            return { inLine: true, challenge: false, holdOn: false, blank: false, phase: 'in_line' };
        }
        const holdOn = looksHoldOn(body);
        const blank = !holdOn && body.trim().length < 40;
        return {
            inLine: false,
            challenge: false,
            holdOn,
            blank,
            phase: holdOn ? 'hold_on' : (blank ? 'blank' : 'joining'),
        };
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
            .catch(() => ({ clicked: false }));
    }

    /**
     * Commercial-style join: issueTicket from the signed-in Chrome context
     * (cookies included), then navigate to /qp. Falls back silently on failure.
     */
    async issueTicketFromSession(page, itemId, qpData, queueUrl) {
        const ticketUrl = resolveIssueTicketUrl(qpData, queueUrl);
        if (!ticketUrl) return { ok: false, reason: 'no_ticket_url' };

        try {
            await this.session.ensurePageOnWalmart(page);
            logger.warn(`[QUEUE] Issuing ticket for ${this.formatItem(itemId)} via signed-in session`);

            const result = await page.evaluate(async (url) => {
                try {
                    const res = await fetch(url, {
                        method: 'GET',
                        credentials: 'include',
                        headers: {
                            Accept: 'application/json, text/plain, */*',
                            'Accept-Language': 'en-US,en;q=0.9',
                            Referer: 'https://www.walmart.com/',
                        },
                    });
                    const text = await res.text();
                    let json = null;
                    try {
                        json = JSON.parse(text);
                    } catch {
                        // some ticket endpoints return opaque payloads
                    }
                    return {
                        ok: res.ok,
                        status: res.status,
                        text: String(text || '').slice(0, 4000),
                        json,
                    };
                } catch (err) {
                    return { ok: false, error: err?.message || 'fetch_failed' };
                }
            }, ticketUrl);

            if (!result?.ok || isTicketErrorPayload(result.json)) {
                logger.warn(`[QUEUE] Ticket fetch failed for ${this.formatItem(itemId)} — ${result?.error || `HTTP ${result?.status || '?'}`} (falling back to page join)`);
                return { ok: false, reason: 'ticket_failed', status: result?.status, ticketUrl };
            }

            const waitingRoomUrl = pickTicketWaitingRoomUrl(
                result.json,
                result.text,
                qpData,
                queueUrl,
            );

            if (!waitingRoomUrl || !isQueuePageUrl(waitingRoomUrl)) {
                logger.warn(`[QUEUE] Ticket OK for ${this.formatItem(itemId)} but no /qp URL — falling back`);
                return { ok: false, reason: 'no_qp_url', ticketUrl };
            }

            logger.warn(`[QUEUE] Ticket issued for ${this.formatItem(itemId)} — opening waiting room`);
            return {
                ok: true,
                ticketUrl,
                waitingRoomUrl,
                status: result.status,
            };
        } catch (err) {
            logger.warn(`[QUEUE] Ticket join error for ${this.formatItem(itemId)} — ${err.message} (falling back)`);
            return { ok: false, reason: 'ticket_error', error: err.message };
        }
    }

    /**
     * Strict in-line confirmation. Landing on /qp is NOT success — require real
     * visible in-line copy. Hold-on / blank pages keep spaced reloads. Unknown
     * /qp UI is NOT reloaded forever (that can dump a seated room).
     */
    async confirmInLine(page, itemId) {
        const key = String(itemId);

        if (this._leaveAlone.has(key)) {
            const peek = await this.peekQueueState(page, itemId);
            if (peek.inLine) {
                this._leaveAlone.delete(key);
                return { inLine: true, holdOn: false, blank: false, challenge: false, reloads: 0, phase: 'in_line' };
            }
            return {
                inLine: false,
                holdOn: !!peek.holdOn,
                blank: !!peek.blank,
                challenge: !!peek.challenge,
                reloads: 0,
                phase: peek.phase || 'joining',
            };
        }

        const windowMs = Math.max(5000, this.config.queueInlineConfirmMs || 75000);
        const maxReloads = Math.max(
            0,
            this.config.queueHoldonMaxReloads
                ?? this.config.queueRenderMaxReloads
                ?? 25,
        );
        const baseReloadMs = Math.max(800, this.config.queueHoldonReloadMs || 2000);
        const perRoundWait = Math.max(1000, this.config.queueRenderWaitMs || 6000);
        const unknownReloadCap = 2;
        const deadline = Date.now() + windowMs;

        let holdOn = false;
        let blank = false;
        let unknownReloads = 0;

        const stopTouching = (result) => {
            this._leaveAlone.add(key);
            return result;
        };

        for (let round = 0; ; round++) {
            if (this.config._shuttingDown) {
                return { inLine: false, holdOn, blank, challenge: false, reloads: round, phase: 'joining' };
            }

            const remaining = deadline - Date.now();
            const slice = Math.min(perRoundWait, Math.max(400, remaining));
            if (remaining <= 0 && round > 0) {
                break;
            }

            await page.waitForFunction(() => {
                const t = (document.body?.innerText || '').trim();
                return t.length > 8;
            }, { timeout: slice, polling: 250 }).catch(() => {});

            const bodyText = await this.getVisibleText(page);
            const onQueuePage = isQueuePageUrl(await this.getPageUrl(page, ''));

            if (await this.pageHasPxChallenge(page)) {
                logger.error(`[QUEUE] PRESS & HOLD challenge on ${this.formatItem(itemId)} — solve it manually in Chrome (auto-refreshing would make it worse)`);
                this.notifyChallenge(itemId);
                return stopTouching({
                    inLine: false,
                    holdOn: false,
                    blank: false,
                    challenge: true,
                    reloads: round,
                    phase: 'challenge',
                });
            }

            if (looksInLine(bodyText) || await this.pageLooksAlreadyInQueue(page)) {
                this._leaveAlone.delete(key);
                return {
                    inLine: true,
                    holdOn: false,
                    blank: false,
                    challenge: false,
                    reloads: round,
                    phase: 'in_line',
                };
            }

            holdOn = looksHoldOn(bodyText);
            blank = !holdOn && bodyText.trim().length < 40;
            const unknownUi = !holdOn && !blank;

            if (unknownUi && onQueuePage) {
                unknownReloads += 1;
                if (unknownReloads > unknownReloadCap) {
                    logger.warn(`[QUEUE] Unknown waiting-room UI for ${this.formatItem(itemId)} — leaving tab alone (will not reload a possible seat)`);
                    return stopTouching({
                        inLine: false,
                        holdOn: false,
                        blank: false,
                        challenge: false,
                        reloads: round,
                        phase: 'joining',
                    });
                }
            }

            if (Date.now() >= deadline || round >= maxReloads) {
                const kind = holdOn ? '"hold on a moment"' : (blank ? 'blank' : 'unconfirmed');
                logger.warn(`[QUEUE] Not confirmed in line for ${this.formatItem(itemId)} — still ${kind} after ${round} reload(s) — leaving tab alone`);
                return stopTouching({
                    inLine: false,
                    holdOn,
                    blank,
                    challenge: false,
                    reloads: round,
                    phase: holdOn ? 'hold_on' : (blank ? 'blank' : 'joining'),
                });
            }

            const label = holdOn ? 'hold-on interstitial' : (blank ? 'blank' : 'not in-line yet');
            logger.warn(`[QUEUE] Waiting room ${label} for ${this.formatItem(itemId)} — reloading (${round + 1}/${maxReloads})`);
            const jitter = Math.round(Math.random() * 1500);
            await delay(baseReloadMs + jitter);
            await page.reload({ waitUntil: 'domcontentloaded', timeout: this.config.timeout }).catch(() => {});
        }

        this._leaveAlone.add(key);
        return {
            inLine: false,
            holdOn,
            blank: blank || !holdOn,
            challenge: false,
            reloads: 0,
            phase: holdOn ? 'hold_on' : 'blank',
        };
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

            if (await this.pageHasPxChallenge(page)) {
                logger.error(`[QUEUE] PRESS & HOLD challenge on ${this.formatItem(itemId)} — solve it manually in Chrome (stopping auto-refresh)`);
                this.notifyChallenge(itemId);
                return { ready: false, reason: 'px_challenge', url: currentUrl, attempt };
            }

            const html = await this.getPageHtml(page);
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

            attempt += 1;
            if (softBlock) {
                logger.warn(`Item not ready — refreshing… (${this.formatItem(itemId)} attempt ${attempt})`);
            } else {
                logger.warn(`Refreshing product (attempt ${attempt}) — waiting for queue… (${this.formatItem(itemId)})`);
            }

            try {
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

    /** Confirm real in-line UI; once in line we never touch the tab again. */
    async finalizeWaitingRoom(page, itemId, extra = {}) {
        const key = String(itemId);
        this._openedItems.add(key);
        this._openPages.set(key, page);
        const url = await this.getPageUrl(page, '');
        this.rememberIdentity(itemId, url, extra.qpData || extractQpData(url, ''));
        const confirm = await this.confirmInLine(page, itemId);
        if (confirm.inLine) {
            this._inLineItems.add(key);
            logger.warn(`[QUEUE] Waiting room open for ${this.formatItem(itemId)} — IN LINE${confirm.reloads ? ` (after ${confirm.reloads} reload(s))` : ''} — done for this item (no further action)`);
        } else if (!confirm.challenge && !extra.alreadyOnQueue) {
            logger.warn(`[QUEUE] Waiting room tab open for ${this.formatItem(itemId)} but not confirmed in line (${confirm.phase}) — leaving tab alone`);
        }
        return {
            opened: true,
            url,
            queueClicked: !!extra.queueClicked,
            buttonLabel: extra.buttonLabel,
            upgraded: !!extra.upgraded,
            alreadyOnQueue: !!extra.alreadyOnQueue,
            refreshed: extra.refreshed,
            waitingRoom: !!confirm.inLine,
            inLine: !!confirm.inLine,
            holdOn: !!confirm.holdOn,
            blank: !!confirm.blank,
            challenge: !!confirm.challenge,
            phase: confirm.phase || (confirm.inLine ? 'in_line' : 'joining'),
            reloads: confirm.reloads || 0,
        };
    }

    /**
     * Existing /qp tab: never navigate unless the monitor has a NEW queue identity.
     * Same waiting room → confirm once, then leave the tab completely alone.
     */
    async upgradeOrReconfirm(itemId, queueUrl, qpData) {
        const key = String(itemId);
        const existing = this._openPages.get(key);
        if (existing?.isClosed?.()) {
            this._openPages.delete(key);
            this._openedItems.delete(key);
        }

        const page = this._openPages.get(key);
        if (page && isQueuePageUrl(page.url?.() || '')) {
            if (this._inLineItems.has(key)) {
                return {
                    opened: true,
                    url: await this.getPageUrl(page, ''),
                    inLine: true,
                    waitingRoom: true,
                    phase: 'in_line',
                    alreadyOnQueue: true,
                };
            }
            if (this.isNewQueueIdentity(itemId, queueUrl, qpData)) {
                this._leaveAlone.delete(key);
                logger.warn(`[QUEUE] New queue identity for ${this.formatItem(itemId)} — ticket join + navigate`);
                return this.upgradeExistingTabToQueue(itemId, queueUrl, qpData);
            }
            return this.finalizeWaitingRoom(page, itemId, { alreadyOnQueue: true, qpData });
        }

        return this.upgradeExistingTabToQueue(itemId, queueUrl, qpData);
    }

    /**
     * Tab already open on product page — navigate it to a real /qp URL when
     * monitoring later discovers one (upgrade path). Issues a session ticket first.
     */
    async upgradeExistingTabToQueue(itemId, queueUrl, qpData = null) {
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

            const qp = (qpData && typeof qpData === 'object')
                ? qpData
                : extractQpData(queueUrl, '');
            let url = queueUrl;
            const ticket = await this.issueTicketFromSession(page, itemId, qp, queueUrl);
            if (ticket.ok && ticket.waitingRoomUrl) {
                url = ticket.waitingRoomUrl;
            }

            logger.warn(`[QUEUE] Upgrading ${this.formatItem(itemId)} to waiting room — ${url}`);
            this.rememberIdentity(itemId, url, qp);
            await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            });
            await this.bringToFrontOnce(itemId, page);

            const landedUrl = await this.getPageUrl(page, url);
            if (isQueuePageUrl(landedUrl)) {
                return this.finalizeWaitingRoom(page, itemId, { upgraded: true });
            }

            this._openedItems.add(key);
            this._openPages.set(key, page);
            logger.warn(`[QUEUE] Upgrade for ${this.formatItem(itemId)} landed on ${landedUrl} — leaving tab`);
            return {
                opened: true,
                url: landedUrl,
                waitingRoom: false,
                inLine: false,
                upgraded: true,
                phase: 'joining',
            };
        } catch (error) {
            if (page && !page.isClosed?.()) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.error(`[QUEUE] Upgrade failed for ${this.formatItem(itemId)} — ${error.message} (tab left open)`);
                return {
                    opened: true,
                    url: await this.getPageUrl(page, queueUrl),
                    waitingRoom: false,
                    inLine: false,
                    upgraded: true,
                    phase: 'joining',
                    error: error.message,
                };
            }
            logger.error(`[QUEUE] Upgrade failed for ${this.formatItem(itemId)} — ${error.message}`);
            return { opened: false, error: error.message, phase: 'joining' };
        } finally {
            this._queueInFlight.delete(key);
        }
    }

    /**
     * Product tab already open, no new /qp yet — retry join button / ready-refresh.
     * Returns null if the tab is gone so the caller can open a fresh one.
     */
    async retryExistingProductTab(itemId, opts = {}) {
        const key = String(itemId);
        const page = this._openPages.get(key);
        if (!page || page.isClosed?.()) {
            this._openPages.delete(key);
            this._openedItems.delete(key);
            return null;
        }

        const currentUrl = await this.getPageUrl(page, '');
        if (isQueuePageUrl(currentUrl)) {
            return this.finalizeWaitingRoom(page, itemId, { alreadyOnQueue: true });
        }

        this._queueInFlight.add(key);
        try {
            if (await this.pageHasPxChallenge(page)) {
                this.notifyChallenge(itemId);
                return {
                    opened: true,
                    url: currentUrl,
                    inLine: false,
                    challenge: true,
                    phase: 'challenge',
                };
            }

            const html = await this.getPageHtml(page);
            if (detectAlreadyInLineSignal(html) || await this.pageLooksAlreadyInQueue(page)) {
                return this.finalizeWaitingRoom(page, itemId);
            }

            const productUrl = buildProductUrl(itemId);
            const hasJoin = await this.pageHasJoinButton(page);
            if (hasJoin) {
                const clickResult = await this.findAndClickQueueButton(page);
                if (clickResult.clicked) {
                    await Promise.race([
                        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => null),
                        delay(Math.max(800, this.config.queuePageSettleMs || 800)),
                    ]);
                }
                const after = await this.getPageUrl(page, currentUrl);
                if (isQueuePageUrl(after) || await this.pageLooksAlreadyInQueue(page)) {
                    return this.finalizeWaitingRoom(page, itemId, {
                        queueClicked: !!clickResult.clicked,
                        buttonLabel: clickResult.label,
                    });
                }
                return {
                    opened: true,
                    url: after,
                    inLine: false,
                    waitingRoom: false,
                    phase: 'joining',
                    queueClicked: !!clickResult.clicked,
                };
            }

            const dropReason = String(opts.reason || '');
            const expectQueue = detectGettingReadySignal(html)
                || dropReason === 'getting_ready'
                || dropReason === 'queue_detected'
                || dropReason === 'queue_redirect'
                || dropReason === 'already_in_line';
            if (expectQueue) {
                const refreshResult = await this.refreshUntilQueueReady(page, itemId, productUrl);
                const landedUrl = refreshResult.url || await this.getPageUrl(page, productUrl);
                if (refreshResult.reason === 'px_challenge') {
                    return {
                        opened: true,
                        url: landedUrl,
                        inLine: false,
                        challenge: true,
                        phase: 'challenge',
                    };
                }
                if (isQueuePageUrl(landedUrl) || refreshResult.reason === 'already_in_queue') {
                    return this.finalizeWaitingRoom(page, itemId, { refreshed: refreshResult.attempt || 0 });
                }
                return {
                    opened: true,
                    url: landedUrl,
                    inLine: false,
                    waitingRoom: false,
                    phase: 'joining',
                    refreshed: refreshResult.attempt || 0,
                };
            }

            return {
                opened: true,
                url: currentUrl,
                inLine: false,
                waitingRoom: false,
                phase: 'joining',
                reason: 'already_opened',
            };
        } finally {
            this._queueInFlight.delete(key);
        }
    }

    /**
     * Open a NEW tab on the shared signed-in Chrome for this drop.
     * Prefer ticket join (issueTicket from session) then /qp; else /ip/{id}
     * and refresh through "getting ready" until join UI / waiting room.
     * Once IN LINE — stop. Bot job is done for that item.
     *
     * @param {string} itemId
     * @param {{ queueUrl?: string|null, reason?: string|null, qpData?: object|null }} [opts]
     */
    async openProductForQueue(itemId, opts = {}) {
        const key = String(itemId);
        const preferred = normalizeWalmartUrl(opts.queueUrl, itemId);
        const goDirectToQueue = isQueuePageUrl(opts.queueUrl) || isQueuePageUrl(preferred);
        const qpData = (opts.qpData && typeof opts.qpData === 'object')
            ? opts.qpData
            : extractQpData(opts.queueUrl || preferred, '');

        if (this._queueInFlight.has(key)) {
            return { opened: false, reason: 'already_opening', inFlight: true, phase: 'joining' };
        }

        if (this._inLineItems.has(key) && !this.hasOpenTab(key)) {
            logger.warn(`[QUEUE] In-line tab gone for ${this.formatItem(itemId)} — will rejoin`);
            this._inLineItems.delete(key);
            this._leaveAlone.delete(key);
        }

        if (this._inLineItems.has(key) && this.hasOpenTab(key)) {
            const seated = this._openPages.get(key);
            return {
                opened: true,
                url: await this.getPageUrl(seated, ''),
                inLine: true,
                waitingRoom: true,
                phase: 'in_line',
                alreadyOnQueue: true,
            };
        }

        if (this._openedItems.has(key)) {
            if (goDirectToQueue) {
                return this.upgradeOrReconfirm(itemId, preferred, qpData);
            }
            const retried = await this.retryExistingProductTab(itemId, opts);
            if (retried) return retried;
        }

        this._queueInFlight.add(key);
        let page = null;
        try {
            await this.session.ensureBrowserAlive();

            const productUrl = buildProductUrl(itemId);
            let url = goDirectToQueue ? preferred : productUrl;

            page = await this.session.acquireQueuePage();

            if (qpData || goDirectToQueue) {
                const ticket = await this.issueTicketFromSession(page, itemId, qpData, preferred);
                if (ticket.ok && ticket.waitingRoomUrl) {
                    url = ticket.waitingRoomUrl;
                } else if (goDirectToQueue) {
                    url = preferred;
                }
            }

            logger.warn(`[QUEUE] Opening ${this.formatItem(itemId)} — ${url}`);
            this.rememberIdentity(itemId, url, qpData);

            await page.goto(url, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            });

            await this.bringToFrontOnce(itemId, page);

            let landedUrl = await this.getPageUrl(page, url);

            if (isQueuePageUrl(landedUrl)) {
                return this.finalizeWaitingRoom(page, itemId);
            }

            if (goDirectToQueue || isQueuePageUrl(url)) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Opened queue URL for ${this.formatItem(itemId)} but landed on ${landedUrl} — leaving tab (no refresh)`);
                return { opened: true, url: landedUrl, queueClicked: false, waitingRoom: false, inLine: false, phase: 'joining' };
            }

            const html = await this.getPageHtml(page);

            if (detectAlreadyInLineSignal(html) || await this.pageLooksAlreadyInQueue(page)) {
                return this.finalizeWaitingRoom(page, itemId);
            }

            const softBlock = detectGettingReadySignal(html);
            const hasJoin = await this.pageHasJoinButton(page);
            const dropReason = String(opts.reason || '');
            const expectQueue = softBlock
                || dropReason === 'getting_ready'
                || dropReason === 'queue_detected'
                || dropReason === 'queue_redirect'
                || dropReason === 'already_in_line';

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
                        phase: 'challenge',
                        refreshed: refreshResult.attempt || 0,
                    };
                }

                if (isQueuePageUrl(landedUrl) || refreshResult.reason === 'already_in_queue') {
                    return this.finalizeWaitingRoom(page, itemId, { refreshed: refreshResult.attempt || 0 });
                }

                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Still waiting for queue UI on ${this.formatItem(itemId)} — tab left open for upgrade`);
                return {
                    opened: true,
                    url: landedUrl,
                    waitingRoom: false,
                    inLine: false,
                    phase: 'joining',
                    refreshed: refreshResult.attempt || 0,
                };
            }

            if (hasJoin) {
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

            if (detectAlreadyInLineSignal(await this.getPageHtml(page)) || await this.pageLooksAlreadyInQueue(page)) {
                return this.finalizeWaitingRoom(page, itemId);
            }

            const clickResult = await this.findAndClickQueueButton(page);
            this._openedItems.add(key);
            this._openPages.set(key, page);

            if (clickResult.clicked) {
                await Promise.race([
                    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => null),
                    delay(Math.max(800, this.config.queuePageSettleMs || 800)),
                ]);
            }

            const afterClickUrl = await this.getPageUrl(page, landedUrl);
            if (isQueuePageUrl(afterClickUrl) || await this.pageLooksAlreadyInQueue(page)) {
                return this.finalizeWaitingRoom(page, itemId, {
                    queueClicked: !!clickResult.clicked,
                    buttonLabel: clickResult.label,
                });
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
                    phase: 'joining',
                };
            }

            logger.warn(`[QUEUE] Product page open for ${this.formatItem(itemId)} — join queue manually if shown`);
            return { opened: true, url: afterClickUrl, queueClicked: false, inLine: false, waitingRoom: false, phase: 'joining' };
        } catch (error) {
            const lastUrl = page ? await this.getPageUrl(page, '') : '';
            const keepTab = page && !page.isClosed?.() && (isQueuePageUrl(lastUrl) || /\/ip\//i.test(lastUrl));
            if (keepTab) {
                this._openedItems.add(key);
                this._openPages.set(key, page);
                logger.warn(`[QUEUE] Error for ${this.formatItem(itemId)} but tab is on ${lastUrl} — leaving it open`);
                logger.error(`[QUEUE] Failed for ${this.formatItem(itemId)} — ${error.message}`, { error: error.message });
                return {
                    opened: true,
                    url: lastUrl,
                    inLine: false,
                    waitingRoom: false,
                    phase: 'joining',
                    error: error.message,
                };
            }
            if (page && !page.isClosed?.()) {
                await page.close().catch(() => {});
            }
            logger.error(`[QUEUE] Failed for ${this.formatItem(itemId)} — ${error.message}`, { error: error.message });
            return { opened: false, error: error.message };
        } finally {
            this._queueInFlight.delete(key);
        }
    }

    isInLine(itemId) {
        return this._inLineItems.has(String(itemId));
    }

    resetItem(itemId) {
        const key = String(itemId);
        this._openedItems.delete(key);
        this._openPages.delete(key);
        this._inLineItems.delete(key);
        this._leaveAlone.delete(key);
        this._queueIdentity.delete(key);
        this._challengeNotified.delete(key);
        this._broughtToFront.delete(key);
    }
}

module.exports = WalmartQueueService;
module.exports.isQueuePageUrl = isQueuePageUrl;
module.exports.QUEUE_BUTTON_PATTERNS = QUEUE_BUTTON_PATTERNS;
module.exports.DROP_LIVE_TEXT_PATTERNS = DROP_LIVE_TEXT_PATTERNS;
