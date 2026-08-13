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
    isQueueItUrl,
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
    /hold on a (moment|minute|second)/i,
    /hold on[,.]?\s*(we'?re|we are|we'?ll|we will)/i,
    /hang on[,.]?\s*(we'?ll|we will|we'?re)?\s*(get you in|be right|trying)/i,
    /trying to get you in/i,
    /we'?ll get you in/i,
    /getting you in(to)? (the )?(queue|line|waiting room)/i,
    /please wait while we (get|put|add) you/i,
];

function looksHoldOn(text) {
    const t = String(text || '');
    if (HOLD_ON_PATTERNS.some((rx) => rx.test(t))) return true;
    // Walmart/Queue-it variants: "Hold on a minute, we're trying to get you in"
    if (/hold on/i.test(t) && /get you in|waiting room|in line|in the queue/i.test(t)) return true;
    return false;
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
        this._joinContext = new Map();
        this._lastTicketRetry = new Map();
    }

    stashJoinContext(itemId, qpData, queueUrl) {
        const key = String(itemId);
        this._joinContext.set(key, {
            qpData: qpData && typeof qpData === 'object' ? qpData : null,
            queueUrl: queueUrl || null,
        });
        if (qpData || queueUrl) this.rememberIdentity(itemId, queueUrl, qpData);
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
     * Commercial join: issueTicket from the signed-in Chrome context (cookies
     * included). A 200/redirect is the actual seat — /qp without a ticket is
     * the hold-on interstitial.
     */
    async fetchIssueTicket(page, ticketUrl) {
        return page.evaluate(async (url) => {
            try {
                const res = await fetch(url, {
                    method: 'GET',
                    credentials: 'include',
                    redirect: 'follow',
                    headers: {
                        Accept: '*/*',
                        'Accept-Language': 'en-US,en;q=0.9',
                        Referer: 'https://www.walmart.com/',
                        Origin: 'https://www.walmart.com',
                    },
                });
                const text = await res.text();
                let json = null;
                try {
                    json = JSON.parse(text);
                } catch {
                    // opaque / HTML payloads are fine — cookies may still be set
                }
                return {
                    ok: res.ok,
                    status: res.status,
                    finalUrl: res.url || '',
                    redirected: !!res.redirected,
                    text: String(text || '').slice(0, 4000),
                    json,
                };
            } catch (err) {
                return { ok: false, error: err?.message || 'fetch_failed' };
            }
        }, ticketUrl);
    }

    ticketResultLooksGood(result) {
        if (!result || result.error) return false;
        if (isTicketErrorPayload(result.json)) return false;
        if (result.ok) return true;
        if (isQueuePageUrl(result.finalUrl) || isQueueItUrl(result.finalUrl)) return true;
        return false;
    }

    resolveTicketWaitingRoom(result, qpData, queueUrl) {
        if (isQueuePageUrl(result?.finalUrl) || isQueueItUrl(result?.finalUrl)) {
            return result.finalUrl;
        }
        return pickTicketWaitingRoomUrl(result?.json, result?.text, qpData, queueUrl);
    }

    async issueTicketFromSession(page, itemId, qpData, queueUrl, opts = {}) {
        const ticketUrl = resolveIssueTicketUrl(qpData, queueUrl);
        if (!ticketUrl) return { ok: false, reason: 'no_ticket_url' };

        const maxAttempts = Math.max(1, opts.attempts ?? this.config.queueTicketAttempts ?? 12);
        const quiet = !!opts.quiet;
        const gapMs = Math.max(80, opts.delayMs ?? this.config.queueTicketRetryDelayMs ?? 200);

        try {
            const here = await this.getPageUrl(page, '');
            // Never bounce a Queue-it /qp tab back to walmart.com home.
            if (!/walmart\.com|queue-it/i.test(here)) {
                await this.session.ensurePageOnWalmart(page);
            }
            if (!quiet) {
                logger.warn(`[QUEUE] Issuing ticket for ${this.formatItem(itemId)} via signed-in session`);
            }

            let result = null;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                result = await this.fetchIssueTicket(page, ticketUrl);
                if (this.ticketResultLooksGood(result)) break;
                const why = result?.error || `HTTP ${result?.status || '?'}`;
                if (!quiet && (attempt === 1 || attempt === maxAttempts || attempt % 4 === 0)) {
                    logger.warn(`[QUEUE] Ticket fetch failed for ${this.formatItem(itemId)} — ${why} (attempt ${attempt}/${maxAttempts})`);
                }
                if (attempt < maxAttempts) await delay(gapMs);
            }

            this._lastTicketRetry.set(String(itemId), Date.now());

            if (!this.ticketResultLooksGood(result)) {
                if (!quiet) {
                    const snippet = String(result?.text || '').replace(/\s+/g, ' ').slice(0, 160);
                    if (snippet) logger.warn(`[QUEUE] Ticket body for ${this.formatItem(itemId)} — ${snippet}`);
                }
                return { ok: false, reason: 'ticket_failed', status: result?.status, ticketUrl };
            }

            const waitingRoomUrl = this.resolveTicketWaitingRoom(result, qpData, queueUrl);
            if (!waitingRoomUrl || (!isQueuePageUrl(waitingRoomUrl) && !isQueueItUrl(waitingRoomUrl))) {
                if (!quiet) logger.warn(`[QUEUE] Ticket OK for ${this.formatItem(itemId)} but no /qp URL — falling back`);
                return { ok: false, reason: 'no_qp_url', ticketUrl };
            }

            if (!quiet) logger.warn(`[QUEUE] Ticket issued for ${this.formatItem(itemId)} — opening waiting room`);
            return {
                ok: true,
                ticketUrl,
                waitingRoomUrl,
                status: result.status,
            };
        } catch (err) {
            if (!quiet) {
                logger.warn(`[QUEUE] Ticket join error for ${this.formatItem(itemId)} — ${err.message} (falling back)`);
            }
            return { ok: false, reason: 'ticket_error', error: err.message, ticketUrl };
        }
    }

    /** Ticket URL if fetch worked; else issueTicket so Chrome can follow Queue-it redirects. */
    async resolveJoinUrl(page, itemId, qpData, preferredQueueUrl) {
        this.stashJoinContext(itemId, qpData, preferredQueueUrl);
        const ticket = await this.issueTicketFromSession(page, itemId, qpData, preferredQueueUrl);
        if (ticket.ok && ticket.waitingRoomUrl) return ticket.waitingRoomUrl;
        if (ticket.ticketUrl) {
            logger.warn(`[QUEUE] Ticket fetch failed for ${this.formatItem(itemId)} — navigating ticket URL in Chrome`);
            return ticket.ticketUrl;
        }
        return preferredQueueUrl;
    }

    async gotoWaitingRoom(page, itemId, url, fallbackUrl) {
        await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        });

        const settleUntil = Date.now() + 3500;
        let landed = await this.getPageUrl(page, url);
        while (Date.now() < settleUntil) {
            landed = await this.getPageUrl(page, url);
            const body = await this.getVisibleText(page);
            if (looksInLine(body) || looksHoldOn(body)) return landed;
            if (isQueuePageUrl(landed) || isQueueItUrl(landed)) return landed;
            await delay(200);
        }

        if (fallbackUrl && fallbackUrl !== url && !isQueuePageUrl(landed) && !isQueueItUrl(landed)) {
            logger.warn(`[QUEUE] Ticket navigation missed waiting room for ${this.formatItem(itemId)} — opening /qp`);
            await page.goto(fallbackUrl, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            }).catch(() => {});
            landed = await this.getPageUrl(page, fallbackUrl);
        }
        return landed;
    }

    async retryTicketOnHoldOn(itemId, page, { confirm = true } = {}) {
        const key = String(itemId);
        const ctx = this._joinContext.get(key);
        if (!ctx) return null;
        const gap = Math.max(400, this.config.queueTicketRetryMs || 1000);
        const last = this._lastTicketRetry.get(key) || 0;
        if (Date.now() - last < gap) return null;
        this._lastTicketRetry.set(key, Date.now());

        const ticket = await this.issueTicketFromSession(page, itemId, ctx.qpData, ctx.queueUrl, {
            attempts: 1,
            quiet: true,
        });
        if (!ticket.ok || !ticket.waitingRoomUrl) return null;

        logger.warn(`[QUEUE] Hold-on ticket retry succeeded for ${this.formatItem(itemId)} — opening waiting room`);
        this._leaveAlone.delete(key);
        await page.goto(ticket.waitingRoomUrl, {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        if (!confirm) return { navigated: true, inLine: false, opened: true, phase: 'joining' };
        return this.finalizeWaitingRoom(page, itemId, { qpData: ctx.qpData, upgraded: true });
    }

    /**
     * Light check of open /qp tabs: lock IN LINE if copy appeared, and retry
     * issueTicket while stuck on hold-on (do not goto the same room).
     */
    async peekOpenQueueTabs() {
        const promotions = [];
        for (const [key, page] of [...this._openPages]) {
            if (this._inLineItems.has(key) || this._queueInFlight.has(key)) continue;
            if (!page || page.isClosed?.()) continue;
            const peek = await this.peekQueueState(page, key);
            if (peek.inLine) {
                this._inLineItems.add(key);
                this._leaveAlone.add(key);
                logger.warn(`[QUEUE] Waiting room open for ${this.formatItem(key)} — IN LINE (late confirm) — done for this item (no further action)`);
                promotions.push({
                    itemId: key,
                    opened: true,
                    inLine: true,
                    waitingRoom: true,
                    phase: 'in_line',
                });
                continue;
            }
            if (peek.challenge) continue;
            if (peek.holdOn) {
                const retried = await this.retryTicketOnHoldOn(key, page);
                if (retried) promotions.push({ itemId: key, ...retried });
            }
        }
        return promotions;
    }

    /**
     * Strict in-line confirmation. Landing on /qp is NOT success.
     * Hold-on: Queue-it is assigning a ticket — wait and retry issueTicket;
     * full refresh only if stuck (spam-reload restarts assignment).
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
                ?? 6,
        );
        const stuckReloadMs = Math.max(700, this.config.queueHoldonReloadMs || 8000);
        const pollMs = 300;
        const unknownReloadCap = 2;
        const deadline = Date.now() + windowMs;
        const startedAt = Date.now();

        let holdOn = false;
        let blank = false;
        let reloads = 0;
        let unknownReloads = 0;
        let lastReloadAt = Date.now();
        let loggedHoldOn = false;

        const stopTouching = (result) => {
            this._leaveAlone.add(key);
            return result;
        };

        const challengeResult = (n) => stopTouching({
            inLine: false,
            holdOn: false,
            blank: false,
            challenge: true,
            reloads: n,
            phase: 'challenge',
        });

        while (Date.now() < deadline) {
            if (this.config._shuttingDown) {
                return { inLine: false, holdOn, blank, challenge: false, reloads, phase: 'joining' };
            }

            await page.waitForFunction(() => {
                const t = (document.body?.innerText || '').trim();
                return t.length > 8;
            }, { timeout: pollMs, polling: 150 }).catch(() => {});

            const bodyText = await this.getVisibleText(page);
            const onQueuePage = isQueuePageUrl(await this.getPageUrl(page, ''));

            if (await this.pageHasPxChallenge(page)) {
                logger.error(`[QUEUE] PRESS & HOLD challenge on ${this.formatItem(itemId)} — solve it manually in Chrome (auto-refreshing would make it worse)`);
                this.notifyChallenge(itemId);
                return challengeResult(reloads);
            }

            if (looksInLine(bodyText) || await this.pageLooksAlreadyInQueue(page)) {
                this._leaveAlone.delete(key);
                return {
                    inLine: true,
                    holdOn: false,
                    blank: false,
                    challenge: false,
                    reloads,
                    phase: 'in_line',
                };
            }

            holdOn = looksHoldOn(bodyText);
            blank = !holdOn && bodyText.trim().length < 40;
            const unknownUi = !holdOn && !blank;

            if (holdOn) {
                if (!loggedHoldOn) {
                    logger.warn(`[QUEUE] Hold-on interstitial for ${this.formatItem(itemId)} — waiting for Queue-it to seat you (retrying ticket; not spam-refreshing)`);
                    loggedHoldOn = true;
                }
                const ticketJoin = await this.retryTicketOnHoldOn(itemId, page, { confirm: false });
                if (ticketJoin?.navigated) {
                    lastReloadAt = Date.now();
                    continue;
                }
                if (Date.now() - lastReloadAt >= stuckReloadMs && reloads < maxReloads) {
                    reloads += 1;
                    const waited = Math.round((Date.now() - startedAt) / 1000);
                    logger.warn(`[QUEUE] Hold-on still seating ${this.formatItem(itemId)} after ${waited}s — one refresh (${reloads}/${maxReloads})`);
                    await page.reload({ waitUntil: 'domcontentloaded', timeout: this.config.timeout }).catch(() => {});
                    lastReloadAt = Date.now();
                    continue;
                }
                await delay(pollMs);
                continue;
            }

            if (unknownUi && onQueuePage) {
                unknownReloads += 1;
                if (unknownReloads > unknownReloadCap) {
                    logger.warn(`[QUEUE] Unknown waiting-room UI for ${this.formatItem(itemId)} — leaving tab alone (will not reload a possible seat)`);
                    return stopTouching({
                        inLine: false,
                        holdOn: false,
                        blank: false,
                        challenge: false,
                        reloads,
                        phase: 'joining',
                    });
                }
            }

            if (reloads >= maxReloads) {
                const kind = holdOn ? '"hold on a moment"' : (blank ? 'blank' : 'unconfirmed');
                logger.warn(`[QUEUE] Not confirmed in line for ${this.formatItem(itemId)} — still ${kind} after ${reloads} reload(s) — leaving tab alone`);
                return stopTouching({
                    inLine: false,
                    holdOn,
                    blank,
                    challenge: false,
                    reloads,
                    phase: holdOn ? 'hold_on' : (blank ? 'blank' : 'joining'),
                });
            }

            const label = blank ? 'blank' : 'not in-line yet';
            logger.warn(`[QUEUE] Waiting room ${label} for ${this.formatItem(itemId)} — reloading (${reloads + 1}/${maxReloads})`);
            await delay(Math.min(600, pollMs + 200));
            await page.reload({ waitUntil: 'domcontentloaded', timeout: this.config.timeout }).catch(() => {});
            reloads += 1;
            lastReloadAt = Date.now();
        }

        const kind = holdOn ? '"hold on a moment"' : (blank ? 'blank' : 'unconfirmed');
        logger.warn(`[QUEUE] Not confirmed in line for ${this.formatItem(itemId)} — still ${kind} after ${reloads} reload(s) — leaving tab alone`);
        this._leaveAlone.add(key);
        return {
            inLine: false,
            holdOn,
            blank: blank || !holdOn,
            challenge: false,
            reloads,
            phase: holdOn ? 'hold_on' : (blank ? 'blank' : 'joining'),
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
            const url = await this.resolveJoinUrl(page, itemId, qp, queueUrl);

            logger.warn(`[QUEUE] Upgrading ${this.formatItem(itemId)} to waiting room — ${url}`);
            this.rememberIdentity(itemId, url, qp);
            const landedUrl = await this.gotoWaitingRoom(page, itemId, url, queueUrl);
            await this.bringToFrontOnce(itemId, page);

            if (isQueuePageUrl(landedUrl)) {
                return this.finalizeWaitingRoom(page, itemId, { upgraded: true, qpData: qp });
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
                url = await this.resolveJoinUrl(page, itemId, qpData, goDirectToQueue ? preferred : productUrl);
            }

            logger.warn(`[QUEUE] Opening ${this.formatItem(itemId)} — ${url}`);
            this.rememberIdentity(itemId, url, qpData);

            let landedUrl = await this.gotoWaitingRoom(
                page,
                itemId,
                url,
                goDirectToQueue ? preferred : null,
            );

            await this.bringToFrontOnce(itemId, page);

            if (isQueuePageUrl(landedUrl)) {
                return this.finalizeWaitingRoom(page, itemId, { qpData });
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
        this._joinContext.delete(key);
        this._lastTicketRetry.delete(key);
    }
}

module.exports = WalmartQueueService;
module.exports.isQueuePageUrl = isQueuePageUrl;
module.exports.QUEUE_BUTTON_PATTERNS = QUEUE_BUTTON_PATTERNS;
module.exports.DROP_LIVE_TEXT_PATTERNS = DROP_LIVE_TEXT_PATTERNS;
