const logger = require('../utils/logger');
const { delay } = require('../utils/retry');
const {
    evaluateOffer,
    extractProductFromNextData,
    parsePrice,
    detectGettingReadySignal,
    detectAlreadyInLineSignal,
} = require('./walmartProduct');

// Drop-live signals (queue / getting-ready / waiting-room) bypass max price + 3P filters.
const DROP_SIGNAL_REASONS = new Set([
    'queue_detected',
    'queue_redirect',
    'getting_ready',
]);

// A real queue is ONLY signalled by a redirect to the /qp waiting room (or a
// qpdata payload with queued:true). The generic queue-module strings
// (issueTicket, waitingRoom, pages/qp-, q-api...) are bundled into EVERY Walmart
// product page's JS, so matching them flags every item as queued — do not use them.
function isQueueResponse(url, html) {
    const u = String(url || '');
    if (/\/qp(?:[/?]|$)/i.test(u) || /[?&]qpdata=/i.test(u)) return true;
    const h = String(html || '');
    if (/"queued"\s*:\s*true/i.test(h) && /qpdata/i.test(h)) return true;
    return false;
}

// PerimeterX / bot-wall soft block. NOT a drop and NOT out-of-stock — a transient
// block to retry through (a real page navigation runs the PX JS and clears it).
function isSoftBlock(url, html) {
    const u = String(url || '');
    if (/\/blocked(?:[/?]|$)/i.test(u) || /px-captcha/i.test(u)) return true;
    const h = String(html || '');
    if (!h) return false;
    if (/__NEXT_DATA__/.test(h)) return false; // a real product page rendered
    return /px-captcha|perimeterx|Robot or human\?|Access (to this page has been )?[Dd]enied|verify you are a human/i.test(h);
}

function isDropLiveReason(reason) {
    return DROP_SIGNAL_REASONS.has(String(reason || ''));
}

function tryParseJson(raw) {
    if (raw == null || raw === '') return null;
    try {
        return JSON.parse(raw);
    } catch {
        try {
            return JSON.parse(decodeURIComponent(raw));
        } catch {
            return null;
        }
    }
}

function extractQpData(url, html) {
    const u = String(url || '');
    const h = String(html || '');

    const fromUrl = u.match(/[?&#]qpdata=([^&#]+)/i);
    if (fromUrl?.[1]) {
        const parsed = tryParseJson(fromUrl[1]);
        if (parsed && typeof parsed === 'object') return parsed;
    }

    const fromHtmlAttr = h.match(/qpdata=["']([^"']+)["']/i);
    if (fromHtmlAttr?.[1]) {
        const parsed = tryParseJson(fromHtmlAttr[1]);
        if (parsed && typeof parsed === 'object') return parsed;
    }

    const fromHtmlJson = h.match(/["']qpdata["']\s*:\s*(\{[\s\S]*?\})/);
    if (fromHtmlJson?.[1]) {
        const parsed = tryParseJson(fromHtmlJson[1]);
        if (parsed && typeof parsed === 'object') return parsed;
    }

    // Embedded URL with qpdata in HTML (redirect / link)
    const embeddedUrl = h.match(/https?:\/\/[^"'<\s]*\/qp\?[^"'<\s]*qpdata=([^"'<\s&]+)/i)
        || h.match(/\/qp\?[^"'<\s]*qpdata=([^"'<\s&]+)/i);
    if (embeddedUrl?.[1]) {
        const parsed = tryParseJson(embeddedUrl[1]);
        if (parsed && typeof parsed === 'object') return parsed;
    }

    return null;
}

function resolveQueueUrl(itemId, finalUrl, html, qpData) {
    const u = String(finalUrl || '');
    if (/\/qp(\?|$|\/)/i.test(u) || /qpdata=/i.test(u)) {
        return u.startsWith('http') ? u : `https://www.walmart.com${u.startsWith('/') ? u : `/${u}`}`;
    }

    const embedded = String(html || '').match(/https?:\/\/(?:www\.)?walmart\.com\/qp\?[^"'<\s]+/i)
        || String(html || '').match(/\/qp\?[^"'<\s]+/i);
    if (embedded?.[0]) {
        const found = embedded[0];
        return found.startsWith('http') ? found : `https://www.walmart.com${found}`;
    }

    if (qpData && typeof qpData === 'object') {
        try {
            const encoded = encodeURIComponent(JSON.stringify(qpData));
            return `https://www.walmart.com/qp?qpdata=${encoded}`;
        } catch {
            // fall through
        }
    }

    return `https://www.walmart.com/ip/${itemId}`;
}

function buildQueueHit(itemId, finalUrl, html, maxPrice) {
    const qpData = extractQpData(finalUrl, html);
    const queueUrl = resolveQueueUrl(itemId, finalUrl, html, qpData);

    const price = parsePrice(
        qpData?.currentPrice
        ?? qpData?.price
        ?? qpData?.item?.currentPrice
        ?? qpData?.item?.price
        ?? qpData?.product?.currentPrice
        ?? qpData?.product?.price
    );
    const name = qpData?.name
        || qpData?.productName
        || qpData?.item?.name
        || qpData?.product?.name
        || null;

    const reason = /\/qp(\?|$|\/)/i.test(String(finalUrl || '')) || /qpdata=/i.test(String(finalUrl || ''))
        ? 'queue_redirect'
        : 'queue_detected';

    return {
        itemId: String(itemId),
        eligible: true,
        inStock: true,
        reason,
        name,
        price,
        sellerName: 'Walmart',
        walmartSeller: true,
        maxPrice: maxPrice ?? null,
        queueUrl,
        qpData: qpData || null,
        dropSignal: true,
    };
}

function buildGettingReadyHit(itemId, finalUrl, html, maxPrice, product = null) {
    const qpData = extractQpData(finalUrl, html);
    const queueUrl = resolveQueueUrl(itemId, finalUrl, html, qpData);

    return {
        itemId: String(itemId),
        eligible: true,
        inStock: true,
        reason: 'getting_ready',
        name: product?.name || null,
        price: product?.price ?? null,
        sellerName: product?.sellerName || 'Walmart',
        walmartSeller: true,
        maxPrice: maxPrice ?? null,
        queueUrl,
        qpData: qpData || null,
        dropSignal: true,
    };
}

/**
 * Inspect HTML for drop-live signals that should open immediately.
 * Queue /qp wins over getting-ready soft-block text.
 */
function inspectDropSignals(itemId, finalUrl, html, maxPrice, product = null) {
    if (isQueueResponse(finalUrl, html)) {
        return { __queueHit: true, hit: buildQueueHit(itemId, finalUrl, html || '', maxPrice) };
    }
    // Getting-ready OR already-in-line both mean the drop is live for monitoring.
    // Queue open path treats them differently (refresh vs leave alone).
    if (detectGettingReadySignal(html) || detectAlreadyInLineSignal(html)) {
        return {
            __queueHit: true,
            hit: buildGettingReadyHit(itemId, finalUrl, html || '', maxPrice, product),
        };
    }
    return null;
}

// How often to re-print an unchanged item so the log proves it's still being checked.
const NO_CHANGE_HEARTBEAT_MS = 30000;

class WalmartApiService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this.lastLoggedStock = new Map();
        this.lastNoChangeLogAt = new Map();
        // Track last non-eligible reason so OOS/3P → drop-signal transitions are clear
        this.lastKnownState = new Map();
        // When an item gets soft-blocked by PerimeterX, stop re-fetching it for a
        // short cooldown — machine-gunning a blocked URL is what escalates the
        // block to the "Press & Hold" challenge. Key -> timestamp we can retry.
        this.softBlockUntil = new Map();
        // Consecutive blocks per item — used to escalate the cooldown (15s, 30s,
        // 60s, 120s cap) so a lingering block gets left alone to actually expire.
        this.softBlockStreak = new Map();
    }

    formatItem(itemId) {
        const key = String(itemId);
        const label = this.config.itemLabels?.[key];
        return label ? `${key} (${label})` : key;
    }

    getMaxPrice(itemId) {
        const key = String(itemId);
        const mapped = this.config.itemMaxPrices?.[key];
        if (mapped == null) return null;
        const n = parseFloat(mapped);
        return Number.isFinite(n) ? n : null;
    }

    describeStatus(result) {
        const pricePart = result.price != null ? ` @ $${result.price}` : '';
        if (result.reason === 'third_party_seller') {
            return `3rd party — ${result.sellerName || 'unknown seller'}${pricePart}`;
        }
        if (result.reason === 'soft_blocked') return 'soft-blocked (PerimeterX)';
        if (result.reason === 'error') return `error (${result.error || 'unknown'})`;
        if (result.eligible) return `Walmart live${pricePart} (${result.reason})`;
        if (result.reason === 'queue_detected' || result.reason === 'queue_redirect') {
            return `queue detected${pricePart}`;
        }
        if (result.reason === 'getting_ready') return `getting ready${pricePart}`;
        if (result.inStock) return `${result.reason}${pricePart}`;
        return `OOS (${result.reason})`;
    }

    /**
     * @returns {'drop'|'change'|'no_change'|'heartbeat'|'silent'}
     */
    logResult(itemId, result) {
        const key = String(itemId);
        const signature = `${!!result.eligible}:${result.reason || 'unknown'}:${result.sellerName || ''}:${result.price ?? ''}:${result.queueUrl || ''}`;
        const name = this.formatItem(itemId);
        const pricePart = result.price != null ? ` @ $${result.price}` : '';
        const prev = this.lastKnownState.get(key);
        const unchanged = this.lastLoggedStock.get(key) === signature;

        this.lastKnownState.set(key, {
            eligible: !!result.eligible,
            reason: result.reason || 'unknown',
            inStock: !!result.inStock,
        });

        // Unchanged — prove we're still checking with a throttled heartbeat
        if (unchanged) {
            const now = Date.now();
            const lastBeat = this.lastNoChangeLogAt.get(key) || 0;
            if (now - lastBeat < NO_CHANGE_HEARTBEAT_MS) return 'silent';
            this.lastNoChangeLogAt.set(key, now);
            logger.info(`No change - ${name} — still ${this.describeStatus(result)}`);
            return 'heartbeat';
        }

        this.lastLoggedStock.set(key, signature);
        this.lastNoChangeLogAt.set(key, Date.now());

        if (result.reason === 'queue_detected' || result.reason === 'queue_redirect') {
            const flip = prev && !prev.eligible ? ' (was OOS/3P → drop live)' : '';
            logger.warn(`DROP SIGNAL - queue_detected - ${name}${pricePart}${flip}`);
            return 'drop';
        }

        if (result.reason === 'getting_ready') {
            const flip = prev && !prev.eligible ? ' (was OOS/3P → drop live)' : '';
            logger.warn(`DROP SIGNAL - getting_ready - ${name}${pricePart}${flip}`);
            return 'drop';
        }

        if (result.eligible && result.reason === 'walmart_in_stock') {
            logger.warn(`DROP SIGNAL - walmart_in_stock - ${name}${pricePart}`);
            return 'drop';
        }

        if (result.eligible && result.reason === 'walmart_in_stock_over_max') {
            const flip = prev && !prev.eligible ? ' (was OOS/3P → drop live)' : '';
            logger.warn(`DROP SIGNAL - walmart_in_stock - ${name}${pricePart} (over max $${result.maxPrice} — opening anyway)${flip}`);
            return 'drop';
        }

        if (result.eligible) {
            logger.warn(`DROP SIGNAL - walmart_in_stock - ${name}${pricePart} (${result.reason})`);
            return 'drop';
        }

        // Soft-block / errors always log — even during fast poll
        if (result.reason === 'soft_blocked') {
            logger.warn(`SOFT-BLOCKED (PerimeterX) - ${name} — backing off, will retry after cooldown`);
            return 'change';
        }

        if (result.reason === 'error') {
            logger.warn(`Error - ${name} (${result.error || result.reason})`);
            return 'change';
        }

        if (result.reason === 'third_party_seller') {
            logger.info(`3rd party only - ${name} — ${result.sellerName || 'unknown seller'}${pricePart}`);
        } else if (result.reason === 'price_above_max') {
            logger.info(`Walmart listed high - ${name}${pricePart} (max $${result.maxPrice})`);
        } else if (result.inStock) {
            logger.info(`Skip - ${name} (${result.reason})${pricePart}`);
        } else {
            logger.info(`OOS - ${name} (${result.reason})`);
        }
        return 'change';
    }

    async fetchProductViaEvaluate(page, itemId) {
        const fetchTimeoutMs = this.config.monitorFetchTimeoutMs || 8000;
        return page.evaluate(async (id, timeoutMs) => {
            // Abort a hung request fast — otherwise this worker page blocks the
            // whole pass (passes never overlap) and delays detecting every item.
            const res = await fetch(`https://www.walmart.com/ip/${id}`, {
                credentials: 'include',
                headers: {
                    accept: 'text/html,application/xhtml+xml',
                    'sec-fetch-dest': 'document',
                    'sec-fetch-mode': 'navigate',
                    'sec-fetch-site': 'same-origin',
                },
                redirect: 'follow',
                signal: AbortSignal.timeout(timeoutMs),
            });
            const html = await res.text().catch(() => null);
            return {
                ok: res.ok,
                status: res.status,
                finalUrl: res.url || '',
                html,
            };
        }, String(itemId), fetchTimeoutMs);
    }

    async fetchProductPage(itemId, page = null) {
        const worker = page || await this.session.getApiWorkerPage();
        const maxPrice = this.getMaxPrice(itemId);

        try {
            const fetched = await this.fetchProductViaEvaluate(worker, itemId);
            if (fetched && (fetched.html || fetched.finalUrl)) {
                const drop = inspectDropSignals(itemId, fetched.finalUrl, fetched.html || '', maxPrice);
                if (drop) return drop;

                // Soft-block on the in-page fetch MUST NOT fall through to a real
                // page.goto — that hammers PerimeterX and escalates to Press & Hold.
                if (isSoftBlock(fetched.finalUrl, fetched.html || '')) {
                    return { __softBlock: true, finalUrl: fetched.finalUrl };
                }

                if (fetched.html) {
                    const product = extractProductFromNextData(fetched.html);
                    // Parse may fail during soft-block; still treat getting-ready as a hit
                    if (!product && detectGettingReadySignal(fetched.html)) {
                        return {
                            __queueHit: true,
                            hit: buildGettingReadyHit(itemId, fetched.finalUrl, fetched.html, maxPrice),
                        };
                    }
                    if (product) return product;
                    // Body present but unparseable and not a known drop/soft-block —
                    // do NOT goto (PX hammering). Treat as transient soft-block.
                    return { __softBlock: true, finalUrl: fetched.finalUrl };
                }

                // Fetch returned a finalUrl but empty body (common PX wall) — do NOT goto.
                return { __softBlock: true, finalUrl: fetched.finalUrl };
            }
        } catch {
            // Fall through to goto fallback only when the in-page fetch itself threw
            // (worker dead / evaluate failed) — not for soft-blocks.
        }

        const url = `https://www.walmart.com/ip/${itemId}`;
        const response = await worker.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: this.config.monitorFetchTimeoutMs || this.config.timeout,
        }).catch(err => ({ ok: () => false, status: () => 0, text: async () => err.message, url: () => url }));

        const finalUrl = (() => {
            try {
                return worker.url?.() || response?.url?.() || url;
            } catch {
                return url;
            }
        })();

        if (!response?.ok?.()) {
            // Even on non-OK, inspect for queue / getting-ready (traffic soft-blocks)
            let html = '';
            try {
                html = await worker.content();
            } catch {
                html = '';
            }
            const drop = inspectDropSignals(itemId, finalUrl, html, maxPrice);
            if (drop) return drop;
            if (isSoftBlock(finalUrl, html)) {
                return { __softBlock: true, finalUrl };
            }
            const status = response?.status?.() || 'error';
            throw new Error(`Product page HTTP ${status}`);
        }

        const html = await worker.content();
        const drop = inspectDropSignals(itemId, finalUrl, html, maxPrice);
        if (drop) return drop;

        const product = extractProductFromNextData(html);
        if (!product) {
            if (detectGettingReadySignal(html)) {
                return {
                    __queueHit: true,
                    hit: buildGettingReadyHit(itemId, finalUrl, html, maxPrice),
                };
            }
            // A real navigation that still can't be parsed is almost always the
            // PerimeterX wall — surface it as a transient block, not OOS.
            if (isSoftBlock(finalUrl, html)) {
                return { __softBlock: true, finalUrl };
            }
            throw new Error('Could not parse __NEXT_DATA__ from product page');
        }

        return product;
    }

    async checkStockOne(itemId, page = null) {
        const key = String(itemId);
        const maxPrice = this.getMaxPrice(key);

        try {
            const product = await this.fetchProductPage(itemId, page);

            if (product?.__queueHit && product.hit) {
                product.hit.logKind = this.logResult(itemId, product.hit);
                return product.hit;
            }

            if (product?.__softBlock) {
                const result = {
                    itemId: key,
                    eligible: false,
                    inStock: false,
                    reason: 'soft_blocked',
                    softBlock: true,
                    maxPrice,
                };
                result.logKind = this.logResult(itemId, result);
                return result;
            }

            const evaluated = evaluateOffer(product, maxPrice);
            const result = {
                itemId: key,
                eligible: evaluated.eligible,
                inStock: evaluated.inStock,
                reason: evaluated.reason,
                name: evaluated.name,
                price: evaluated.price,
                sellerName: evaluated.sellerName,
                walmartSeller: evaluated.walmartSeller,
                maxPrice,
                dropSignal: !!evaluated.eligible,
            };
            result.logKind = this.logResult(itemId, result);
            return result;
        } catch (error) {
            // Never treat a queue / getting-ready page as plain OOS/error if we can still detect it
            const msg = String(error.message || '');
            if (isQueueResponse(msg, msg)) {
                const hit = buildQueueHit(itemId, msg, msg, maxPrice);
                hit.logKind = this.logResult(itemId, hit);
                return hit;
            }
            if (detectGettingReadySignal(msg)) {
                const hit = buildGettingReadyHit(itemId, msg, msg, maxPrice);
                hit.logKind = this.logResult(itemId, hit);
                return hit;
            }
            if (isSoftBlock(msg, msg)) {
                const result = {
                    itemId: key,
                    eligible: false,
                    inStock: false,
                    reason: 'soft_blocked',
                    softBlock: true,
                    maxPrice,
                };
                result.logKind = this.logResult(itemId, result);
                return result;
            }
            const result = {
                itemId: key,
                eligible: false,
                inStock: false,
                reason: 'error',
                error: error.message,
                maxPrice,
            };
            result.logKind = this.logResult(itemId, result);
            return result;
        }
    }

    // One stock check with the shared cooldown/backoff bookkeeping. Returns the
    // result and records escalating per-item cooldowns on soft blocks.
    async checkOneWithCooldown(itemId, page) {
        const key = String(itemId);
        if (this.config._shuttingDown) {
            return {
                itemId: key,
                eligible: false,
                inStock: false,
                reason: 'shutdown',
                maxPrice: this.getMaxPrice(itemId),
            };
        }
        // If PerimeterX just blocked this item, don't re-fetch it yet — that
        // only deepens the block. Report it as still soft-blocked (no request).
        const cooldownUntil = this.softBlockUntil.get(key) || 0;
        if (Date.now() < cooldownUntil) {
            return {
                itemId: key,
                eligible: false,
                inStock: false,
                reason: 'soft_blocked',
                softBlock: true,
                cooled: true,
                maxPrice: this.getMaxPrice(itemId),
            };
        }
        const result = await this.checkStockOne(itemId, page);
        if (result?.reason === 'soft_blocked') {
            // Back off this item with a jittered cooldown that DOUBLES on
            // each consecutive block (capped) — a lingering PX block clears
            // fastest when we leave it completely alone.
            const streak = (this.softBlockStreak.get(key) || 0) + 1;
            this.softBlockStreak.set(key, streak);
            const base = this.config.softBlockCooldownMs || 15000;
            const mult = Math.min(2 ** (streak - 1), 8); // 15s → 30s → 60s → 120s cap
            this.softBlockUntil.set(key, Date.now() + Math.round(base * mult * (0.75 + Math.random() * 0.5)));
        } else {
            this.softBlockUntil.delete(key);
            this.softBlockStreak.delete(key);
        }
        return result;
    }

    // Watcher-pool path: each proxy checks ITS OWN items sequentially (spaced),
    // all proxies in parallel. The buyer Chrome sends nothing.
    async checkStockBatchViaWatchers(itemIds) {
        const groups = await this.watcherPool.assignItems(itemIds);
        if (!groups || !groups.size) return null;

        const spacing = Math.max(0, this.config.stockBatchDelayMs || 0);
        const indexOf = new Map(itemIds.map((id, i) => [String(id), i]));
        const results = new Array(itemIds.length);

        await Promise.all([...groups.entries()].map(async ([watcher, group], gIdx) => {
            if (spacing) {
                await delay(Math.round((gIdx / groups.size) * spacing + Math.random() * spacing));
            }
            let blocked = 0;
            let checked = 0;
            for (const itemId of group) {
                if (this.config._shuttingDown) break;
                const result = await this.checkOneWithCooldown(itemId, watcher.page);
                results[indexOf.get(String(itemId))] = result;
                if (!result.cooled) {
                    checked += 1;
                    if (result.reason === 'soft_blocked') blocked += 1;
                }
                if (spacing) {
                    await delay(Math.round(spacing * (0.4 + Math.random() * 0.6)));
                }
            }
            this.watcherPool.reportPass(watcher, checked, blocked);
        }));

        // Items nobody could cover (all proxies resting, no fallback) — mark transient.
        for (let i = 0; i < itemIds.length; i++) {
            if (!results[i]) {
                results[i] = {
                    itemId: String(itemIds[i]),
                    eligible: false,
                    inStock: false,
                    reason: 'soft_blocked',
                    softBlock: true,
                    cooled: true,
                    maxPrice: this.getMaxPrice(itemIds[i]),
                };
            }
        }
        return results;
    }

    async checkStockBatch(itemIds) {
        if (this.config._shuttingDown) return [];
        if (!itemIds?.length) return [];

        // Proxy watchers carry all monitoring when configured — keeps the
        // logged-in Chrome clean for queue joining.
        if (this.watcherPool?.isActive()) {
            const viaWatchers = await this.checkStockBatchViaWatchers(itemIds).catch(err => {
                logger.error(`Watcher pool pass failed — ${err.message}; falling back to local monitoring`);
                return null;
            });
            if (viaWatchers) return viaWatchers;
        }

        await this.session.ensureBrowserAlive();

        const concurrency = Math.min(
            Math.max(1, this.config.monitorConcurrency || 4),
            itemIds.length
        );
        const pages = await this.session.getOrCreateMonitorPages(concurrency);
        const results = new Array(itemIds.length);
        let nextIndex = 0;

        // Spread requests so all workers don't fire in one synchronized burst and
        // each worker doesn't machine-gun back-to-back — both are PerimeterX
        // velocity signals. Stagger each worker's start and add a jittered gap
        // between its requests. spacing=0 disables (behaves like before).
        const spacing = Math.max(0, this.config.stockBatchDelayMs || 0);

        const runWorker = async (page, workerIndex) => {
            if (spacing) {
                // stagger start across the batch window
                await delay(Math.round((workerIndex / Math.max(1, pages.length)) * spacing + Math.random() * spacing));
            }
            while (true) {
                const i = nextIndex++;
                if (i >= itemIds.length) return;
                results[i] = await this.checkOneWithCooldown(itemIds[i], page);
                // jittered gap before this worker grabs its next item
                if (spacing && nextIndex < itemIds.length) {
                    await delay(Math.round(spacing * (0.4 + Math.random() * 0.6)));
                }
            }
        };

        await Promise.all(pages.map((page, idx) => runWorker(page, idx)));
        return results;
    }
}

module.exports = WalmartApiService;
module.exports.isQueueResponse = isQueueResponse;
module.exports.isDropLiveReason = isDropLiveReason;
module.exports.buildQueueHit = buildQueueHit;
module.exports.buildGettingReadyHit = buildGettingReadyHit;
module.exports.extractQpData = extractQpData;
module.exports.inspectDropSignals = inspectDropSignals;
