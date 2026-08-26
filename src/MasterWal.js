const logger = require('./utils/logger');
const { delay } = require('./utils/retry');

const SessionService = require('./services/SessionService');
const WalmartApiService = require('./services/WalmartApiService');
const WalmartQueueService = require('./services/WalmartQueueService');
const WatcherPool = require('./services/WatcherPool');
const { buildProductUrl } = require('./services/walmartProduct');
const isQueuePageUrl = WalmartQueueService.isQueuePageUrl;

// Drop-live signals (queue / getting-ready / waiting-room) bypass max price + 3P filters.
// Max price and 3P remain optional gates only for plain Walmart buybox in-stock hits.

// Non-authoritative pass outcomes: don't clobber a known drop state or reset queues.
const TRANSIENT_REASONS = new Set(['soft_blocked', 'error', 'shutdown']);

class MasterWal {
    constructor(config) {
        this.config = config;
        this.watchlist = config.itemIds;
        this.session = new SessionService(config);
        this.apiService = null;
        this.queueService = null;
        this.watcherPool = null;
        this.monitoringPassRunning = false;
        this.monitoringActive = false;
        this.monitoringTimeout = null;
        this.stockStatus = new Map();
        this.alertedItems = new Set();
        // Tab opened for this item (may still be on product / getting-ready).
        this.queueOpenedItems = new Set();
        // Confirmed in waiting room / in line — bot is DONE for this item.
        this.queueInLineItems = new Set();
        // Per-SKU queue UI phase while joining: joining|hold_on|blank|challenge|in_line
        this.queuePhases = new Map();
        this.lastPassAt = null;
        this.lastPassStartedAt = 0;
        this.passCount = 0;
        this.fastPollUntil = 0;
        this.lastPassHadBlock = false;
        this.shuttingDown = false;
        this._watcherRestartPromise = null;
        this._openHandlers = new Map(); // itemId -> in-flight handleInStock promise
        this._pendingUpgrade = new Map(); // itemId -> latest /qp hit while join in flight
        this._lastJoinAttempt = new Map();
        this._discordInLineSent = new Set();
        this._discordUnconfirmedSent = new Set();
        this.monitorBlind = false;
    }

    isOperational() {
        return this.monitoringActive && !this.shuttingDown;
    }

    formatItem(itemId) {
        const key = String(itemId);
        const label = this.config.itemLabels?.[key];
        return label ? `${key} (${label})` : key;
    }

    ensureCredentials() {
        if (!(this.config.walmartEmail || '').trim() || !(this.config.walmartPassword || '').trim()) {
            throw new Error('Walmart email and password are required — add them in Account settings');
        }
    }

    async init() {
        this.ensureCredentials();

        if (!this.watchlist.length) {
            throw new Error('No item IDs configured. Add at least one Walmart item SKU in the dashboard.');
        }

        await this.session.bootstrap();
        if (!this.session.loggedIn) {
            throw new Error('Walmart login required — sign in via Chrome and try again');
        }

        this.apiService = new WalmartApiService(this.session, this.config);
        this.queueService = new WalmartQueueService(this.session, this.config);

        // Watcher/buyer split: when proxies are configured, ALL monitoring runs
        // in a separate logged-out Chrome behind the proxies — this (logged-in)
        // Chrome only ever opens queues, so its PX reputation stays clean.
        if ((this.config.monitorProxies || []).length) {
            this.watcherPool = new WatcherPool(this.config);
            const ok = await this.watcherPool.init().catch(err => {
                logger.error(`Watcher pool failed to start — ${err.message}`);
                return false;
            });
            if (ok) {
                this.apiService.watcherPool = this.watcherPool;
            } else {
                this.watcherPool = null;
                logger.error('Watcher proxies are configured but the pool is down — buyer Chrome will NOT monitor (protecting queue identity). Fix proxies and restart.');
            }
        }
    }

    applyConfig(newConfig) {
        const prevProxies = JSON.stringify(this.config.monitorProxies || []);
        const prevFallback = this.config.fallbackProxy || '';

        this.config = { ...this.config, ...newConfig };
        this.watchlist = [...(newConfig.itemIds || [])];

        for (const itemId of [...this.stockStatus.keys()]) {
            if (!this.watchlist.includes(itemId)) this.stockStatus.delete(itemId);
        }
        for (const itemId of [...this.alertedItems]) {
            if (!this.watchlist.includes(itemId)) this.alertedItems.delete(itemId);
        }
        for (const itemId of [...this.queueOpenedItems]) {
            if (!this.watchlist.includes(itemId)) {
                this.queueOpenedItems.delete(itemId);
                this.queueInLineItems.delete(itemId);
                this.queuePhases.delete(itemId);
                this._pendingUpgrade.delete(itemId);
                this._lastJoinAttempt.delete(itemId);
                this._discordInLineSent.delete(itemId);
                this._discordUnconfirmedSent.delete(itemId);
                this.queueService?.resetItem(itemId);
            }
        }
        for (const itemId of [...this.queueInLineItems]) {
            if (!this.watchlist.includes(itemId)) {
                this.queueInLineItems.delete(itemId);
                this.queuePhases.delete(itemId);
            }
        }
        for (const itemId of [...this.queuePhases.keys()]) {
            if (!this.watchlist.includes(itemId)) this.queuePhases.delete(itemId);
        }

        // Keep session + services on the same config object (proxies, timeouts, etc.).
        if (this.session) this.session.config = this.config;
        if (this.apiService) this.apiService.config = this.config;
        if (this.queueService) this.queueService.config = this.config;
        if (this.watcherPool) this.watcherPool.config = this.config;

        const nextProxies = JSON.stringify(this.config.monitorProxies || []);
        const nextFallback = this.config.fallbackProxy || '';
        const proxiesChanged = prevProxies !== nextProxies || prevFallback !== nextFallback;

        if (this.monitoringActive && proxiesChanged) {
            logger.warn('Proxy settings changed — restarting watcher pool (buyer Chrome stays signed in)');
            this._watcherRestartRequested = true;
            if (!this._watcherRestartPromise) {
                this._watcherRestartPromise = (async () => {
                    while (this._watcherRestartRequested) {
                        this._watcherRestartRequested = false;
                        await this.restartWatcherPool();
                    }
                })()
                    .catch((err) => {
                        logger.error(`Watcher pool restart failed — ${err.message}`);
                    })
                    .finally(() => {
                        this._watcherRestartPromise = null;
                    });
            }
        }

        if (this.monitoringActive) {
            this.scheduleNextPoll();
        }

        logger.info(`Settings reloaded — watching ${this.watchlist.length} item(s)`);
    }

    async restartWatcherPool() {
        if (this.watcherPool) {
            await this.watcherPool.shutdown().catch(() => {});
            this.watcherPool = null;
            if (this.apiService) this.apiService.watcherPool = null;
        }

        if ((this.config.monitorProxies || []).length) {
            this.watcherPool = new WatcherPool(this.config);
            const ok = await this.watcherPool.init().catch((err) => {
                logger.error(`Watcher pool failed to start — ${err.message}`);
                return false;
            });
            if (this.apiService) {
                this.apiService.watcherPool = ok ? this.watcherPool : null;
            }
            if (ok) {
                logger.info(`Watcher pool restarted — ${this.watcherPool.watchers.length} prox${this.watcherPool.watchers.length === 1 ? 'y' : 'ies'} carrying monitoring`);
            } else {
                this.watcherPool = null;
                logger.error('Watcher pool restart failed — buyer Chrome will NOT monitor (protecting queue identity)');
            }
        } else {
            logger.info('Watcher proxies cleared — add MONITOR_PROXIES to keep monitoring off the buyer Chrome');
        }
    }

    getCurrentPollInterval() {
        if (Date.now() < this.fastPollUntil) {
            return this.config.fastPollIntervalMs || 500;
        }
        return this.config.pollInterval || 5000;
    }

    // The actual delay before the next pass: base interval, backed off if we're
    // being soft-blocked, plus random jitter so we don't look metronomic.
    computeNextDelayMs() {
        let interval = this.getCurrentPollInterval();
        if (this.lastPassHadBlock) {
            interval = Math.round(interval * (this.config.softBlockBackoffFactor || 2));
        }
        const ratio = this.config.pollJitterRatio ?? 0.25;
        if (ratio > 0) {
            const spread = interval * ratio;
            interval = Math.round(interval - spread + Math.random() * spread * 2);
        }
        return Math.max(200, interval);
    }

    activateFastPoll() {
        const duration = this.config.fastPollDurationMs || 300000;
        const until = Date.now() + duration;
        const wasActive = Date.now() < this.fastPollUntil;
        if (until > this.fastPollUntil) {
            this.fastPollUntil = until;
            if (!wasActive) {
                logger.warn(`Fast poll enabled — checking every ${this.config.fastPollIntervalMs || 500}ms for ${Math.round(duration / 60000)} min`);
            }
            if (this.monitoringActive) {
                this.scheduleNextPoll();
            }
        }
    }

    scheduleNextPoll() {
        if (this.monitoringTimeout) {
            clearTimeout(this.monitoringTimeout);
            this.monitoringTimeout = null;
        }
        if (!this.monitoringActive) return;

        // Fixed-rate cadence: fire the next pass `interval` after the last pass
        // STARTED, not after it finished — so pass duration doesn't stack on top
        // of the interval. If a pass ran longer than the interval, fire now.
        const interval = this.computeNextDelayMs();
        const elapsed = this.lastPassStartedAt ? Date.now() - this.lastPassStartedAt : interval;
        const ms = Math.max(0, interval - elapsed);
        this.monitoringTimeout = setTimeout(async () => {
            await this.runMonitoringPass();
            this.scheduleNextPoll();
        }, ms);
    }

    async notifyDiscord(itemId, result, queueResult = null) {
        if (!this.config.discordWebhook || this.config.discordWebhook.includes('...')) return;

        const label = this.config.itemLabels?.[String(itemId)];
        const itemLine = result?.name || label || `Item ${itemId}`;
        const pricePart = result?.price ? ` — $${result.price}` : '';
        const isQueue = result?.reason === 'queue_detected' || result?.reason === 'queue_redirect';
        const isGettingReady = result?.reason === 'getting_ready';
        const url = queueResult?.url || result?.queueUrl || buildProductUrl(itemId);

        let content;
        if (queueResult?.challenge) {
            content = `MasterWal: **PRESS & HOLD CHALLENGE** — ${itemLine}${pricePart}\nSolve it in Chrome NOW to keep your spot.\n${url}`;
        } else if (queueResult?.inLine) {
            content = `MasterWal: **IN LINE** — ${itemLine}${pricePart}\nConfirmed in waiting room — leave the tab alone.\n${url}`;
        } else if (queueResult?.holdOn || queueResult?.blank || queueResult?.phase === 'hold_on' || queueResult?.phase === 'blank') {
            content = `MasterWal: **NOT IN LINE YET** — ${itemLine}${pricePart}\nWaiting room open but it hasn't seated us. The bot is still retrying — check the tab.\n${url}`;
        } else if (isQueue && queueResult?.opened) {
            content = `MasterWal: **QUEUE DETECTED — JOINING** — ${itemLine}${pricePart}\nWaiting room open; confirming in-line (not locked yet).\n${url}`;
        } else if (isGettingReady && queueResult?.opened) {
            content = `MasterWal: **DROP LIVE (GETTING READY) — PAGE OPENED** — ${itemLine}${pricePart}\nRefreshing until queue appears.\n${url}`;
        } else if (queueResult?.queueClicked) {
            content = `MasterWal: **QUEUE JOIN CLICKED** — ${itemLine}${pricePart}\nSold by Walmart\n${url}`;
        } else if (queueResult?.opened) {
            content = `MasterWal: **WALMART IN STOCK — PAGE OPENED** — ${itemLine}${pricePart}\nJoin the queue in Chrome if shown.\n${url}`;
        } else if (isQueue) {
            content = `MasterWal: **QUEUE DETECTED** — ${itemLine}${pricePart}\n${url}`;
        } else if (isGettingReady) {
            content = `MasterWal: **DROP LIVE — GETTING READY** — ${itemLine}${pricePart}\n${url}`;
        } else {
            content = `MasterWal: **WALMART IN STOCK** — ${itemLine}${pricePart}\n${url}`;
        }

        await fetch(this.config.discordWebhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content }),
        }).then(res => {
            if (!res.ok) {
                logger.warn('Discord notification failed', { status: res.status });
            }
        }).catch(err => {
            logger.warn('Discord notification failed', { error: err.message });
        });
    }

    markInLine(itemId) {
        const key = String(itemId);
        this.queueInLineItems.add(key);
        this.queueOpenedItems.add(key);
        this.queuePhases.set(key, 'in_line');
        this._pendingUpgrade.delete(key);
    }

    setQueuePhase(itemId, phase) {
        const key = String(itemId);
        if (!phase) return;
        this.queuePhases.set(key, phase);
    }

    applyQueueResult(itemId, queueResult) {
        const key = String(itemId);
        if (queueResult?.inLine || queueResult?.alreadyInQueue) {
            this.markInLine(itemId);
            return 'in_line';
        }
        if (queueResult?.opened || queueResult?.inFlight || queueResult?.reason === 'already_opening') {
            this.queueOpenedItems.add(key);
            const phase = queueResult.phase
                || (queueResult.challenge ? 'challenge'
                    : queueResult.holdOn ? 'hold_on'
                        : queueResult.blank ? 'blank'
                            : 'joining');
            this.setQueuePhase(itemId, phase);
            return phase;
        }
        if (this.queueService?.hasOpenTab(itemId)) {
            this.queueOpenedItems.add(key);
            this.setQueuePhase(itemId, queueResult?.phase || 'joining');
            return 'joining';
        }
        this.queueOpenedItems.delete(key);
        this.queuePhases.delete(key);
        this.queueService?.resetItem(itemId);
        return 'failed';
    }

    maybeNotifyDiscord(itemId, result, queueResult, isNewAlert) {
        if (!this.config.discordWebhook || this.config.discordWebhook.includes('...')) return;
        const key = String(itemId);

        if (queueResult?.inLine && !this._discordInLineSent.has(key)) {
            this._discordInLineSent.add(key);
            this.notifyDiscord(itemId, result, queueResult).catch(err => {
                logger.warn('Discord notification failed', { error: err.message });
            });
            return;
        }

        const unconfirmed = !queueResult?.inLine && !queueResult?.challenge && (
            queueResult?.holdOn || queueResult?.blank
            || queueResult?.phase === 'hold_on' || queueResult?.phase === 'blank'
        );
        if (unconfirmed && !this._discordUnconfirmedSent.has(key) && !this._discordInLineSent.has(key)) {
            this._discordUnconfirmedSent.add(key);
            this.notifyDiscord(itemId, result, queueResult).catch(err => {
                logger.warn('Discord notification failed', { error: err.message });
            });
            return;
        }

        if (isNewAlert && !queueResult?.inLine && !queueResult?.challenge) {
            this.notifyDiscord(itemId, result, queueResult).catch(err => {
                logger.warn('Discord notification failed', { error: err.message });
            });
        }
    }

    shouldRetryJoin(itemId, result) {
        const key = String(itemId);
        if (this.queueInLineItems.has(key)) return false;
        const phase = this.queuePhases.get(key);
        if (phase === 'challenge') return false;
        const hasQp = isQueuePageUrl(result?.queueUrl);

        // Already on /qp — only re-enter if the monitor has a NEW queue identity.
        // Same waiting room must never be navigated again (dumps seats / hold-on).
        if (this.queueService?.isOnQueuePage(itemId)) {
            return hasQp && this.queueService.isNewQueueIdentity(itemId, result.queueUrl, result.qpData);
        }

        if (hasQp) return true;
        if (!this.queueOpenedItems.has(key)) return true;
        if (phase === 'joining' || phase === 'blank' || phase === 'hold_on' || !phase) {
            const last = this._lastJoinAttempt.get(key) || 0;
            return Date.now() - last >= (this.config.queueJoinRetryMs || 8000);
        }
        return false;
    }

    reconcileQueueTabs() {
        if (!this.queueService) return;
        for (const key of [...this.queueInLineItems]) {
            if (this._openHandlers.has(key)) continue;
            if (this.queueService.hasOpenTab(key)) continue;
            logger.warn(`[QUEUE] In-line tab gone for ${this.formatItem(key)} — will rejoin if drop is still live`);
            this.queueInLineItems.delete(key);
            this.queueOpenedItems.delete(key);
            this.queuePhases.delete(key);
            this.queueService.resetItem(key);
        }
        for (const key of [...this.queueOpenedItems]) {
            if (this.queueInLineItems.has(key) || this._openHandlers.has(key)) continue;
            if (this.queueService.hasOpenTab(key)) continue;
            logger.warn(`[QUEUE] Join tab gone for ${this.formatItem(key)} — allowing a fresh open`);
            this.queueOpenedItems.delete(key);
            this.queuePhases.delete(key);
            this.queueService.resetItem(key);
        }
    }

    async handleInStock(itemId, result) {
        const key = String(itemId);
        if (!this.isOperational()) return;

        if (this.queueInLineItems.has(key)) return;

        const queueUrl = result?.queueUrl || null;
        const hasQp = isQueuePageUrl(queueUrl);

        if (this._openHandlers.has(key)) {
            if (hasQp) {
                this._pendingUpgrade.set(key, result);
                logger.warn(`[QUEUE] Queued /qp upgrade for ${this.formatItem(itemId)} (join still in flight)`);
            }
            return;
        }

        if (this.queueOpenedItems.has(key) && !this.shouldRetryJoin(itemId, result)) return;

        this._openHandlers.set(key, true);
        try {
            const run = (async () => {
                this.activateFastPoll();
                this.queueOpenedItems.add(key);
                this.setQueuePhase(itemId, this.queuePhases.get(key) || 'joining');
                this._lastJoinAttempt.set(key, Date.now());

                const dropReason = result?.reason || 'walmart_in_stock';
                const isNewAlert = !this.alertedItems.has(key);
                if (isNewAlert) {
                    this.alertedItems.add(key);
                    if (dropReason === 'queue_detected' || dropReason === 'queue_redirect') {
                        logger.warn(`DROP SIGNAL - queue_detected - ${this.formatItem(itemId)} — opening waiting room`);
                    } else if (dropReason === 'already_in_line') {
                        logger.warn(`DROP SIGNAL - already_in_line - ${this.formatItem(itemId)} — opening to confirm seat`);
                    } else if (dropReason === 'getting_ready') {
                        logger.warn(`DROP SIGNAL - getting_ready - ${this.formatItem(itemId)} — opening + refresh until queue`);
                    } else {
                        logger.warn(`DROP SIGNAL - walmart_in_stock - ${this.formatItem(itemId)} — opening now`);
                    }
                } else if (hasQp && this.queueService?.isNewQueueIdentity(itemId, queueUrl, result?.qpData)) {
                    logger.warn(`DROP SIGNAL - /qp upgrade for ${this.formatItem(itemId)} — new queue identity, navigating`);
                }

                let queueResult = null;
                try {
                    if (this.config.autoOpenQueue !== false) {
                        queueResult = await this.queueService.openProductForQueue(itemId, {
                            queueUrl,
                            reason: dropReason,
                            qpData: result?.qpData || null,
                        });
                        this.applyQueueResult(itemId, queueResult);

                        const pending = this._pendingUpgrade.get(key);
                        this._pendingUpgrade.delete(key);
                        if (
                            pending
                            && !this.queueInLineItems.has(key)
                            && this.queuePhases.get(key) !== 'challenge'
                            && isQueuePageUrl(pending.queueUrl)
                            && this.queueService.isNewQueueIdentity(itemId, pending.queueUrl, pending.qpData)
                        ) {
                            logger.warn(`[QUEUE] Applying queued /qp upgrade for ${this.formatItem(itemId)}`);
                            queueResult = await this.queueService.openProductForQueue(itemId, {
                                queueUrl: pending.queueUrl,
                                reason: pending.reason || dropReason,
                                qpData: pending.qpData || null,
                            });
                            this.applyQueueResult(itemId, queueResult);
                        }
                    }
                } catch (err) {
                    logger.error(`[QUEUE] Join handler error for ${this.formatItem(itemId)} — ${err.message}`);
                    if (this.queueService?.hasOpenTab(itemId)) {
                        this.queueOpenedItems.add(key);
                        this.setQueuePhase(itemId, this.queuePhases.get(key) || 'joining');
                    }
                }

                this.maybeNotifyDiscord(itemId, result, queueResult, isNewAlert);
            })();

            this._openHandlers.set(key, run);
            await run;
        } finally {
            this._openHandlers.delete(key);
        }
    }

    async runMonitoringPass() {
        if (this.monitoringPassRunning) return;
        this.monitoringPassRunning = true;
        this.lastPassStartedAt = Date.now();

        try {
            this.reconcileQueueTabs();
            if (this.queueService) {
                const promotions = await this.queueService.peekOpenQueueTabs();
                for (const promo of promotions) {
                    if (!promo?.itemId) continue;
                    this.applyQueueResult(promo.itemId, promo);
                    // A seat won by the background retry loop still deserves the ping.
                    if (promo.inLine) {
                        const stock = this.stockStatus.get(String(promo.itemId));
                        this.maybeNotifyDiscord(promo.itemId, stock, promo, false);
                    }
                }
            }
            this.config._isFastPoll = Date.now() < this.fastPollUntil;
            const results = await this.apiService.checkStockBatch(this.watchlist);
            this.lastPassAt = new Date().toISOString();
            this.passCount += 1;

            for (const r of results) {
                const key = String(r.itemId);
                // Transient outcomes (block/error/shutdown) are NOT authoritative —
                // never let them overwrite a known drop state or reset an open queue.
                if (TRANSIENT_REASONS.has(r.reason)) {
                    const existing = this.stockStatus.get(key);
                    if (existing) {
                        existing.checkedAt = this.lastPassAt;
                    } else {
                        this.stockStatus.set(key, {
                            eligible: false,
                            inStock: false,
                            reason: r.reason,
                            name: '',
                            price: null,
                            sellerName: '',
                            walmartSeller: false,
                            maxPrice: r.maxPrice ?? this.config.itemMaxPrices?.[key] ?? null,
                            queueUrl: null,
                            checkedAt: this.lastPassAt,
                        });
                    }
                    continue;
                }

                const wasEligible = this.stockStatus.get(key)?.eligible;
                this.stockStatus.set(key, {
                    eligible: !!r.eligible,
                    inStock: !!r.inStock,
                    reason: r.reason || 'unknown',
                    name: r.name || '',
                    price: r.price || null,
                    sellerName: r.sellerName || '',
                    walmartSeller: !!r.walmartSeller,
                    maxPrice: r.maxPrice ?? this.config.itemMaxPrices?.[key] ?? null,
                    queueUrl: r.queueUrl || null,
                    qpData: r.qpData || null,
                    checkedAt: this.lastPassAt,
                });

                if (!r.eligible && wasEligible) {
                    // Never reset during an active drop window:
                    // - already in line → keep the spot
                    // - tab open / opening → one OOS flicker must not spawn a second tab
                    // Soft-block/error are TRANSIENT and never reach here.
                    if (
                        !this.queueInLineItems.has(key)
                        && !this.queueOpenedItems.has(key)
                        && !this._openHandlers.has(key)
                    ) {
                        this.alertedItems.delete(key);
                    }
                }
            }

            // A soft block means PerimeterX is throttling us. Do NOT speed up into
            // it — hammering escalates to the "Press & Hold" human challenge.
            // Ignore cooldown stubs (no real request) so one cooling item doesn't
            // double the whole pass delay.
            this.lastPassHadBlock = results.some(r => r.reason === 'soft_blocked' && !r.cooled);

            // Open / retry join for every eligible drop we aren't already in line for.
            const hits = results.filter((r) => {
                if (!r.eligible) return false;
                const key = String(r.itemId);
                if (this.queueInLineItems.has(key)) return false;
                if (this.queueOpenedItems.has(key) && !this.shouldRetryJoin(key, r)) return false;
                return true;
            });

            if (hits.length) {
                this.activateFastPoll();
                for (const result of hits) {
                    if (!this.isOperational()) break;
                    this.handleInStock(result.itemId, result).catch(err => {
                        logger.error('In-stock handler error', { itemId: result.itemId, error: err.message });
                    });
                }
            }

            const proxiesConfigured = (this.config.monitorProxies || []).length > 0;
            this.monitorBlind = proxiesConfigured && results.length > 0
                && results.every((r) => r.reason === 'soft_blocked');
            if (this.monitorBlind) {
                logger.error('Monitor blind — all watcher proxies resting or down. Buyer Chrome stays quiet. Drop signals will resume when a proxy recovers.');
            }

            const DROP_LIVE = new Set(['getting_ready', 'queue_detected', 'queue_redirect', 'already_in_line']);
            const pendingDrop = this.watchlist.some((itemId) => {
                const key = String(itemId);
                if (this.queueInLineItems.has(key)) return false;
                if (this.queueOpenedItems.has(key)) return true;
                const stock = this.stockStatus.get(key);
                if (stock?.eligible || DROP_LIVE.has(stock?.reason)) return true;
                return false;
            });
            if (!pendingDrop && Date.now() < this.fastPollUntil) {
                const graceUntil = Date.now() + (this.config.fastPollGraceMs || 30000);
                if (graceUntil < this.fastPollUntil) {
                    this.fastPollUntil = graceUntil;
                    logger.info('All drops handled — easing off fast poll');
                }
            }

            const drops = results.filter(r => r.eligible).length;
            const blocked = results.filter(r => r.reason === 'soft_blocked').length;
            const errors = results.filter(r => r.reason === 'error').length;
            const changed = results.filter(r => r.logKind === 'change' || r.logKind === 'drop').length;
            const unchanged = results.length - changed;
            const intervalMs = this.getCurrentPollInterval();
            const parts = [
                `${results.length} checked`,
                `${unchanged} no change`,
            ];
            if (changed) parts.push(`${changed} updated`);
            if (drops) parts.push(`${drops} DROP`);
            if (blocked) parts.push(`${blocked} blocked`);
            if (errors) parts.push(`${errors} error(s)`);
            logger.info(`Pass #${this.passCount} — ${parts.join(', ')} | next check in ${intervalMs}ms`);
        } catch (error) {
            logger.error('Monitoring pass error', { error: error.message });
        } finally {
            this.monitoringPassRunning = false;
        }
    }

    async startMonitoring() {
        await this.init();
        logger.info('MasterWal ready — drop signals (queue/getting-ready/Walmart stock) open ASAP | max price + 3P optional for buybox only');
        logger.info(`Account: ${this.maskEmail(this.config.walmartEmail)}`);

        const watchSummary = this.watchlist.map(t => this.formatItem(t)).join(', ');
        if (this.watcherPool?.isActive()) {
            const n = this.watcherPool.watchers.length;
            logger.info(`Watching ${this.watchlist.length} item(s) via ${n} prox${n === 1 ? 'y' : 'ies'} (~${Math.ceil(this.watchlist.length / n)} item(s) each): ${watchSummary}`);
        } else if ((this.config.monitorProxies || []).length) {
            logger.error('Watcher proxies configured but pool is down — skipping local monitoring to protect the buyer Chrome. Fix proxies and restart.');
        } else {
            const concurrency = Math.min(
                Math.max(1, this.config.monitorConcurrency || 4),
                this.watchlist.length || 1
            );
            logger.info(`Watching ${this.watchlist.length} item(s) via ${concurrency} fetch worker(s): ${watchSummary}`);
        }
        logger.info(`Poll interval: ${this.config.pollInterval}ms (fast: ${this.config.fastPollIntervalMs}ms on drop signals)`);
        if (this.config.autoOpenQueue !== false) {
            const refreshMs = this.config.queueReadyRefreshIntervalMs || 1500;
            const windowMs = this.config.queueReadyRefreshWindowMs || 75000;
            logger.info(`Auto open queue: ON — open ASAP; soft-block refresh every ${refreshMs}ms up to ${Math.round(windowMs / 1000)}s`);
        }

        this.monitoringActive = true;
        await this.runMonitoringPass();
        this.scheduleNextPoll();
    }

    maskEmail(email) {
        if (!email || !email.includes('@')) return 'account';
        const [local, domain] = email.split('@');
        const masked = local.length <= 2 ? `${local[0]}***` : `${local.slice(0, 2)}***`;
        return `${masked}@${domain}`;
    }

    async shutdown() {
        this.shuttingDown = true;
        this.config._shuttingDown = true;
        this.monitoringActive = false;
        if (this.monitoringTimeout) {
            clearTimeout(this.monitoringTimeout);
            this.monitoringTimeout = null;
        }

        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
            const busy =
                this.monitoringPassRunning ||
                (this.queueService && !this.queueService.isIdle());
            if (!busy) break;
            await delay(100);
        }

        if (this.watcherPool) {
            await this.watcherPool.shutdown().catch(() => {});
            this.watcherPool = null;
        }
        await this.session.shutdown();
        logger.info('Bot stopped');
    }

    getWatchlistStatus() {
        return this.watchlist.map((itemId) => {
            const key = String(itemId);
            const stock = this.stockStatus.get(key) || { eligible: false, inStock: false, reason: 'pending' };
            let phase = 'watching';
            if (this.queueInLineItems.has(key)) phase = 'in_line';
            else if (this.queuePhases.has(key)) phase = this.queuePhases.get(key);
            else if (this.queueOpenedItems.has(key)) phase = 'joining';
            else if (stock.reason === 'queue_detected' || stock.reason === 'queue_redirect' || stock.reason === 'already_in_line') phase = 'queue_detected';
            else if (stock.reason === 'getting_ready') phase = 'getting_ready';
            else if (stock.eligible) phase = 'walmart_hit';
            else if (stock.reason === 'soft_blocked') phase = 'soft_blocked';
            else if (stock.inStock) phase = 'skip';

            return {
                itemId: key,
                label: this.config.itemLabels?.[key] || '',
                stockInStock: !!stock.eligible,
                stockReason: stock.reason || 'unknown',
                name: stock.name || '',
                price: stock.price,
                sellerName: stock.sellerName || '',
                maxPrice: stock.maxPrice ?? this.config.itemMaxPrices?.[key] ?? null,
                queueUrl: stock.queueUrl || null,
                phase,
                alerted: this.alertedItems.has(key),
            };
        });
    }

    getRuntimeStatus() {
        return {
            watchlist: this.watchlist,
            watchlistStatus: this.getWatchlistStatus(),
            loggedIn: this.session?.loggedIn ?? false,
            autoOpenQueue: this.config.autoOpenQueue !== false,
            itemLabels: this.config.itemLabels || {},
            itemMaxPrices: this.config.itemMaxPrices || {},
            passCount: this.passCount,
            lastPassAt: this.lastPassAt,
            fastPollActive: Date.now() < this.fastPollUntil,
            currentPollIntervalMs: this.getCurrentPollInterval(),
            fastPollUntil: this.fastPollUntil ? new Date(this.fastPollUntil).toISOString() : null,
            watcherProxies: this.watcherPool?.isActive() ? this.watcherPool.getStatus() : null,
            monitorBlind: !!this.monitorBlind,
        };
    }
}

module.exports = MasterWal;
