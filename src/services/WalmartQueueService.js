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
// Safe to trust ANYWHERE, including a product page.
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

// Only trusted while the tab is actually ON a /qp waiting room. Too loose for a
// product page (e.g. "estimated wait" also shows up in delivery copy) but on /qp
// these phrasings only ever mean we already have a seat.
const IN_LINE_ON_QUEUE_PAGE_PATTERNS = [
    /estimated wait/i,
    /wait\s*time/i,
    /(saved|holding|reserved)\s+your\s+(spot|place)/i,
    /almost your turn/i,
    /it'?s your turn/i,
    /ahead of you/i,
    /people\s+in\s+(line|front)/i,
    /keep this (page|window|tab) open/i,
    /do not (close|refresh) (this|the) (page|window|tab)/i,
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
    // Walmart variants: "Hold on a minute, we're trying to get you in"
    if (/hold on/i.test(t) && /get you in|waiting room|in line|in the queue/i.test(t)) return true;
    return false;
}

function looksInLine(text, onQueuePage = false) {
    const t = String(text || '');
    // Hold-on copy sometimes contains "waiting room"/"in line" as the thing it is
    // still TRYING to do — it must never satisfy the looser on-/qp patterns.
    if (looksHoldOn(t)) {
        return ALREADY_IN_QUEUE_PATTERNS.some((rx) => rx.test(t));
    }
    if (ALREADY_IN_QUEUE_PATTERNS.some((rx) => rx.test(t))) return true;
    if (detectAlreadyInLineSignal(t)) return true;
    if (onQueuePage && IN_LINE_ON_QUEUE_PAGE_PATTERNS.some((rx) => rx.test(t))) return true;
    return false;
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
        this._lastReloadAt = new Map();
        this._reloadCount = new Map();
        this._loggedCopy = new Map();
        this._loggedTicketError = new Set();
        this._ticketClaimed = new Set();
        this._working = new Set();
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
        return this._queueInFlight.size === 0 && this._working.size === 0;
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
        const text = await this.getVisibleText(page);
        const onQueuePage = isQueuePageUrl(await this.getPageUrl(page, ''));
        return looksInLine(text, onQueuePage);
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

    /**
     * The only page classifier. A waiting room has exactly three states that
     * matter:
     *   in_line   — we hold a seat. Never touch the tab again.
     *   challenge — PerimeterX wants a human. Never touch the tab again.
     *   unseated  — anything else (blank, "hold on a moment", copy we don't
     *               recognise). We hold NO seat, so working the tab is free.
     * Collapsing blank/hold-on/unknown into one "unseated" bucket is deliberate:
     * guessing Walmart's exact copy is what previously stranded us on hold-on.
     */
    async readQueueState(page, itemId) {
        const url = await this.getPageUrl(page, '');
        const onQueuePage = isQueuePageUrl(url);
        const text = await this.getVisibleText(page);

        if (await this.pageHasPxChallenge(page)) {
            this.notifyChallenge(itemId);
            return { inLine: false, challenge: true, unseated: false, phase: 'challenge', url, text, onQueuePage };
        }
        if (looksInLine(text, onQueuePage)) {
            return { inLine: true, challenge: false, unseated: false, phase: 'in_line', url, text, onQueuePage };
        }

        const holdOn = looksHoldOn(text);
        const blank = text.trim().length < 40;
        return {
            inLine: false,
            challenge: false,
            unseated: true,
            holdOn,
            blank,
            phase: holdOn ? 'hold_on' : (blank ? 'blank' : 'joining'),
            url,
            text,
            onQueuePage,
        };
    }

    /**
     * Record what the waiting room actually says, once per distinct wording.
     * When Walmart ships copy we don't match, this log is the only way to learn
     * what to add — guessing blind is what cost the Aug 13 drop. Logging on
     * change (not once) captures the blank → hold-on → seated progression.
     */
    logQueueCopy(itemId, state) {
        const key = String(itemId);
        const snippet = String(state.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const seen = this._loggedCopy.get(key) || [];
        if (seen.includes(snippet) || seen.length >= 4) return;
        this._loggedCopy.set(key, [...seen, snippet]);
        logger.warn(`[QUEUE] Waiting-room copy for ${this.formatItem(itemId)} (${state.phase}) — "${snippet || '(page rendered empty)'}"`);
        if (seen.length === 0) {
            logger.info(`[QUEUE] Waiting-room URL for ${this.formatItem(itemId)} — ${state.url}`);
        }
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
     * issueTicket from the tab's own context so the request carries the signed-in
     * cookies. Referer/Origin are forbidden fetch headers — the browser sets them
     * from the page, which is exactly what we want here.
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

    /**
     * Ask Walmart for a ticket using THIS tab's own queue token.
     *
     * The token in the live /qp URL was minted for the signed-in buyer session.
     * The monitor's copy came from a logged-out proxy context, and replaying it
     * is what made issueTicket answer HTTP 500 and strand us on "hold on a
     * moment" — so the live URL always wins over the stashed monitor data.
     */
    async issueTicketOnPage(page, itemId) {
        const key = String(itemId);
        const ctx = this._joinContext.get(key) || {};
        const liveUrl = await this.getPageUrl(page, '');
        const liveQp = extractQpData(liveUrl, '');
        const qpData = liveQp || ctx.qpData || null;
        const queueUrl = isQueuePageUrl(liveUrl) ? liveUrl : (ctx.queueUrl || null);

        const ticketUrl = resolveIssueTicketUrl(qpData, queueUrl);
        if (!ticketUrl) return { ok: false, reason: 'no_ticket_url' };

        const result = await this.fetchIssueTicket(page, ticketUrl).catch(err => ({
            ok: false,
            error: err?.message || 'evaluate_failed',
        }));

        if (!this.ticketResultLooksGood(result)) {
            // Once per item: the real error body is the only clue we get about
            // why Walmart refuses to seat us.
            if (!this._loggedTicketError.has(key)) {
                this._loggedTicketError.add(key);
                const why = result?.error || `HTTP ${result?.status || '?'}`;
                const snippet = String(result?.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
                logger.warn(`[QUEUE] issueTicket refused for ${this.formatItem(itemId)} — ${why}${snippet ? ` — ${snippet}` : ''}`);
                logger.info(`[QUEUE] issueTicket URL for ${this.formatItem(itemId)} — ${ticketUrl}`);
            }
            return { ok: false, reason: 'ticket_failed', status: result?.status, ticketUrl };
        }

        const waitingRoomUrl = this.resolveTicketWaitingRoom(result, qpData, queueUrl);
        return {
            ok: true,
            ticketUrl,
            waitingRoomUrl: waitingRoomUrl || queueUrl || null,
            status: result.status,
        };
    }

    /**
     * Navigate to the product page and let Walmart hand this session its own /qp
     * token, exactly like a human opening the listing. `fallbackUrl` (the
     * monitor's /qp) is only used if Walmart declines to redirect us.
     */
    async gotoWaitingRoom(page, itemId, url, fallbackUrl) {
        // Counts as a load, so the refresh cadence starts from here rather than
        // firing a pointless reload the instant we arrive.
        this._lastReloadAt.set(String(itemId), Date.now());
        await page.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        });

        const settleUntil = Date.now() + Math.max(500, this.config.queueRedirectSettleMs || 3500);
        let landed = await this.getPageUrl(page, url);
        while (Date.now() < settleUntil) {
            landed = await this.getPageUrl(page, url);
            if (isQueuePageUrl(landed)) return landed;
            const body = await this.getVisibleText(page);
            if (looksInLine(body) || looksHoldOn(body)) return landed;
            await delay(200);
        }

        if (fallbackUrl && fallbackUrl !== url && !isQueuePageUrl(landed)) {
            logger.warn(`[QUEUE] ${this.formatItem(itemId)} did not redirect to a waiting room — trying the monitor's /qp`);
            await page.goto(fallbackUrl, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            }).catch(() => {});
            landed = await this.getPageUrl(page, fallbackUrl);
        }
        return landed;
    }

    /**
     * Human-paced refresh cadence. Refreshing ~every 5s is what actually seats
     * you; refreshing much faster is what earns a "Robot or human" wall, so the
     * gap grows the longer a room refuses to seat us.
     */
    reloadGapMs(reloadsSoFar) {
        const base = Math.max(1000, this.config.queueReloadMs || 4000);
        const cap = Math.max(base, this.config.queueReloadMaxMs || 15000);
        const grown = Math.round(base * (1 + reloadsSoFar * 0.35));
        const jitter = 0.85 + Math.random() * 0.3;
        return Math.round(Math.min(cap, grown) * jitter);
    }

    /**
     * One round of work on a waiting room that has NOT seated us. There is no
     * spot to lose here, so both levers are safe; they just cost different
     * amounts of PerimeterX attention.
     *   - issueTicket is a plain XHR: cheap, run it often.
     *   - a reload is what actually seats you by hand: run it on the human-paced
     *     cadence above, never faster.
     */
    async workUnseatedQueueTab(page, itemId, state) {
        const key = String(itemId);
        if (this.config._shuttingDown || page.isClosed?.()) return 'stopped';
        const now = Date.now();

        const reloads = this._reloadCount.get(key) || 0;
        const cadenceReady = now - (this._lastReloadAt.get(key) || 0) >= this.reloadGapMs(reloads);

        const ticketGap = Math.max(300, this.config.queueTicketRetryMs || 1200);
        if (now - (this._lastTicketRetry.get(key) || 0) >= ticketGap) {
            this._lastTicketRetry.set(key, now);
            const ticket = await this.issueTicketOnPage(page, itemId);
            // The first ticket to come back OK is the moment worth reacting to, so
            // claim it immediately. After that a ticket that keeps saying OK while
            // the room still won't seat us is meaningless, and reloading on every
            // probe would be exactly the refresh storm PerimeterX punishes.
            const firstClaim = !this._ticketClaimed.has(key);
            if (ticket.ok && (firstClaim || cadenceReady)) {
                this._ticketClaimed.add(key);
                logger.warn(`[QUEUE] Ticket issued for ${this.formatItem(itemId)} — loading the waiting room to claim it`);
                const target = isQueuePageUrl(ticket.waitingRoomUrl) ? ticket.waitingRoomUrl : null;
                await this.navigateQueueTab(page, itemId, target);
                return 'ticket';
            }
        }

        if (!cadenceReady) return 'waiting';

        this._reloadCount.set(key, reloads + 1);
        const target = state.onQueuePage ? null : this.fallbackQueueUrl(itemId);
        logger.warn(`[QUEUE] ${this.formatItem(itemId)} still not in line (${state.phase}) — refresh ${reloads + 1}`);
        await this.navigateQueueTab(page, itemId, target);
        return 'reload';
    }

    /** Monitor's /qp for this item, or its product page as a last resort. */
    fallbackQueueUrl(itemId) {
        const ctx = this._joinContext.get(String(itemId));
        if (isQueuePageUrl(ctx?.queueUrl)) return ctx.queueUrl;
        return buildProductUrl(itemId);
    }

    async navigateQueueTab(page, itemId, url) {
        // Bounded well under config.timeout: a wedged waiting-room navigation
        // must not hold up the next attempt (or the monitoring pass).
        const timeout = Math.min(this.config.timeout || 30000, 15000);
        this._lastReloadAt.set(String(itemId), Date.now());
        try {
            if (url) {
                await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
            } else {
                await page.reload({ waitUntil: 'domcontentloaded', timeout });
            }
        } catch (err) {
            logger.info(`[QUEUE] Refresh issue for ${this.formatItem(itemId)} — ${err.message}`);
        }
        this._lastReloadAt.set(String(itemId), Date.now());
    }

    /**
     * Runs every monitoring pass. Seats get locked the moment the copy appears,
     * and rooms that still haven't seated us keep getting worked — the join
     * window ending must never mean the bot quits on a live drop.
     */
    async peekOpenQueueTabs() {
        const promotions = [];
        if (this.config._shuttingDown) return promotions;
        for (const [key, page] of [...this._openPages]) {
            if (this._inLineItems.has(key) || this._queueInFlight.has(key)) continue;
            if (!page || page.isClosed?.()) continue;

            const state = await this.readQueueState(page, key);
            if (state.inLine) {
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
            // A Press & Hold needs the user; touching it only makes it worse.
            if (state.challenge || this._leaveAlone.has(key)) continue;

            // Only rooms get worked. A tab parked on a plain product page (a
            // restock with no queue) must not be refreshed forever — that is
            // PerimeterX exposure for nothing.
            const ctx = this._joinContext.get(key);
            if (!state.onQueuePage && !isQueuePageUrl(ctx?.queueUrl)) continue;

            this.logQueueCopy(key, state);
            // Deliberately not awaited: a refresh can take seconds and the
            // monitoring pass that called us must not wait on it.
            if (!this._working.has(key)) {
                this._working.add(key);
                this.workUnseatedQueueTab(page, key, state)
                    .catch(err => logger.info(`[QUEUE] Retry issue for ${this.formatItem(key)} — ${err.message}`))
                    .finally(() => this._working.delete(key));
            }
            promotions.push({ itemId: key, opened: true, inLine: false, phase: state.phase });
        }
        return promotions;
    }

    /**
     * Strict in-line confirmation — landing on /qp is NOT success.
     *
     * Only two outcomes end the loop early: a seat (stop forever) and a Press &
     * Hold (stop, the user must solve it). Everything else means we are unseated,
     * and an unseated room has no spot to protect, so we keep working it until
     * the window closes. peekOpenQueueTabs picks the item back up after that, so
     * the window ending is a hand-off, never a surrender.
     */
    async confirmInLine(page, itemId) {
        const key = String(itemId);
        const windowMs = Math.max(5000, this.config.queueInlineConfirmMs || 90000);
        const deadline = Date.now() + windowMs;
        const startedAt = Date.now();
        const pollMs = 400;

        const seated = () => {
            this._leaveAlone.delete(key);
            return {
                inLine: true,
                holdOn: false,
                blank: false,
                challenge: false,
                reloads: this._reloadCount.get(key) || 0,
                phase: 'in_line',
            };
        };

        while (Date.now() < deadline) {
            if (this.config._shuttingDown) break;

            // Give a fresh navigation a beat to paint before judging it.
            await page.waitForFunction(() => {
                const t = (document.body?.innerText || '').trim();
                return t.length > 8;
            }, { timeout: pollMs, polling: 150 }).catch(() => {});

            const state = await this.readQueueState(page, itemId);

            if (state.inLine) return seated();

            if (state.challenge) {
                logger.error(`[QUEUE] PRESS & HOLD challenge on ${this.formatItem(itemId)} — solve it manually in Chrome (auto-refreshing would make it worse)`);
                this._leaveAlone.add(key);
                return {
                    inLine: false,
                    holdOn: false,
                    blank: false,
                    challenge: true,
                    reloads: this._reloadCount.get(key) || 0,
                    phase: 'challenge',
                };
            }

            // A solved challenge leaves the tab workable again.
            this._leaveAlone.delete(key);
            this.logQueueCopy(itemId, state);
            await this.workUnseatedQueueTab(page, itemId, state);
            await delay(pollMs);
        }

        const finalState = await this.readQueueState(page, itemId);
        if (finalState.inLine) return seated();

        const reloads = this._reloadCount.get(key) || 0;
        const waited = Math.round((Date.now() - startedAt) / 1000);
        logger.warn(`[QUEUE] Still not in line for ${this.formatItem(itemId)} after ${waited}s / ${reloads} refresh(es) — tab stays open and keeps retrying every pass`);
        return {
            inLine: false,
            holdOn: !!finalState.holdOn,
            blank: !!finalState.blank,
            challenge: !!finalState.challenge,
            reloads,
            phase: finalState.phase || 'joining',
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
                logger.warn(`[QUEUE] New queue identity for ${this.formatItem(itemId)} — re-entering`);
                return this.upgradeExistingTabToQueue(itemId, queueUrl, qpData);
            }
            this.stashJoinContext(itemId, qpData, queueUrl);
            return this.finalizeWaitingRoom(page, itemId, { alreadyOnQueue: true, qpData });
        }

        return this.upgradeExistingTabToQueue(itemId, queueUrl, qpData);
    }

    /**
     * Tab already open on product page — navigate it to the waiting room when
     * monitoring later discovers one (upgrade path).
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
            this.stashJoinContext(itemId, qp, queueUrl);
            const url = buildProductUrl(itemId);

            logger.warn(`[QUEUE] Upgrading ${this.formatItem(itemId)} to waiting room — ${url}`);
            this.rememberIdentity(itemId, queueUrl, qp);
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
     * Enter via /ip/{id} and let Walmart route us: straight to a waiting room if
     * the drop is queued, otherwise refresh through "getting ready" until the
     * join UI or the waiting room shows up.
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

            page = await this.session.acquireQueuePage();
            this.stashJoinContext(itemId, qpData, goDirectToQueue ? preferred : null);

            // Always enter through the product page. Walmart then mints a queue
            // token for THIS signed-in session; replaying the token the watcher
            // proxy saw is what gets issueTicket rejected and parks us on
            // "hold on a moment". The monitor's /qp is only a fallback for when
            // Walmart declines to redirect us.
            logger.warn(`[QUEUE] Opening ${this.formatItem(itemId)} — ${productUrl}`);
            this.rememberIdentity(itemId, preferred, qpData);

            let landedUrl = await this.gotoWaitingRoom(
                page,
                itemId,
                productUrl,
                goDirectToQueue ? preferred : null,
            );

            await this.bringToFrontOnce(itemId, page);

            if (isQueuePageUrl(landedUrl)) {
                return this.finalizeWaitingRoom(page, itemId, { qpData });
            }

            // Monitoring proved a waiting room exists for this SKU, so a landing
            // that isn't /qp is a miss, not a verdict — keep working the tab.
            if (goDirectToQueue) {
                logger.warn(`[QUEUE] ${this.formatItem(itemId)} landed on ${landedUrl} instead of a waiting room — retrying`);
                return this.finalizeWaitingRoom(page, itemId, { qpData });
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
        this._lastReloadAt.delete(key);
        this._reloadCount.delete(key);
        this._loggedCopy.delete(key);
        this._loggedTicketError.delete(key);
        this._ticketClaimed.delete(key);
        this._working.delete(key);
    }
}

module.exports = WalmartQueueService;
module.exports.isQueuePageUrl = isQueuePageUrl;
module.exports.QUEUE_BUTTON_PATTERNS = QUEUE_BUTTON_PATTERNS;
module.exports.DROP_LIVE_TEXT_PATTERNS = DROP_LIVE_TEXT_PATTERNS;
