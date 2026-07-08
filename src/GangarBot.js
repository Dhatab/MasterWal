const logger = require('./utils/logger');
const { delay } = require('./utils/retry');

const SessionService = require('./services/SessionService');
const TargetApiService = require('./services/TargetApiService');
const TargetCartService = require('./services/TargetCartService');
const TargetCheckoutService = require('./services/TargetCheckoutService');

class GangarBot {
    constructor(config) {
        this.config = config;
        this.watchlist = config.tcins;
        this.session = new SessionService(config);
        this.apiService = null;
        this.cartService = null;
        this.checkoutService = null;
        this.monitoringPassRunning = false;
        this.monitoringActive = false;
        this.monitoringTimeout = null;
        this.orderCounts = new Map();
        this.cartAcquired = new Set();
        this.cartItems = new Map();
        this.checkoutPending = new Map();
        this.purchaseInProgress = new Set();
        this.stockStatus = new Map();
        this.lastPassAt = null;
        this.passCount = 0;
        this.fastPollUntil = 0;
        this.shuttingDown = false;
        this.cartFightActive = false;
        this.fightStopTcin = null;
        this.activeFights = new Set();
        this.lastCompleteSkipLog = new Map();
        this.burstUntil = 0;
        this.prewarmAt = new Map();
    }

    sortByPriority(tcins) {
        const priority = new Set((this.config.tcinPriority || []).map(String));
        return [...tcins].sort((a, b) => {
            const ap = priority.has(String(a)) ? 0 : 1;
            const bp = priority.has(String(b)) ? 0 : 1;
            if (ap !== bp) return ap - bp;
            return String(a).localeCompare(String(b));
        });
    }

    activateBurstMode() {
        const duration = this.config.burstDurationMs || 60000;
        this.burstUntil = Date.now() + duration;
        this.config._burstUntil = this.burstUntil;
    }

    isCartFightActive() {
        return this.cartFightActive || this.purchaseInProgress.size > 0;
    }

    async resetSessionForNextPurchase() {
        logger.warn('[SESSION] Resetting Target session before next purchase round');
        const page = await this.session.getCheckoutPage();
        if (this.session.authService) {
            await this.session.authService.ensureFreshTokens(page).catch(() => {});
        }
        const { registerGuestSession } = require('./services/targetCartSession');
        await registerGuestSession(page, this.config, { loggedIn: true }).catch(() => {});
        await page.goto('https://www.target.com/cart', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        await delay(500);
    }

    async prewarmWatchlist() {
        if (this.config.prewarmOnStart === false) return;
        const sorted = this.sortByPriority(this.watchlist);
        logger.info(`Pre-warming ${sorted.length} product page(s) (priority first)...`);
        await this.cartService.prewarmProductPages(sorted);
        const now = Date.now();
        for (const tcin of sorted) {
            this.prewarmAt.set(String(tcin), now);
        }
        logger.info('Product pre-warm complete');
    }

    isOperational() {
        return this.monitoringActive && !this.shuttingDown;
    }

    formatTcin(tcin) {
        const key = String(tcin);
        const label = this.config.tcinLabels?.[key];
        return label ? `${key} (${label})` : key;
    }

    async init() {
        if (!this.watchlist.length) {
            throw new Error('No TCINs configured. Add at least one TCIN in the dashboard.');
        }

        await this.session.bootstrap();
        this.apiService = new TargetApiService(this.session, this.config);
        this.cartService = new TargetCartService(this.session, this.config);
        this.checkoutService = new TargetCheckoutService(this.session, this.config);
    }

    applyConfig(newConfig) {
        this.config = { ...this.config, ...newConfig };
        this.watchlist = [...(newConfig.tcins || [])];

        for (const tcin of [...this.orderCounts.keys()]) {
            if (!this.watchlist.includes(tcin)) this.orderCounts.delete(tcin);
        }
        for (const tcin of [...this.cartAcquired]) {
            if (!this.watchlist.includes(tcin)) this.resetTcinPurchaseState(tcin);
        }
        for (const tcin of [...this.purchaseInProgress]) {
            if (!this.watchlist.includes(tcin)) this.purchaseInProgress.delete(tcin);
        }
        for (const tcin of [...this.stockStatus.keys()]) {
            if (!this.watchlist.includes(tcin)) this.stockStatus.delete(tcin);
        }
        for (const key of [...this.activeFights]) {
            if (!this.watchlist.includes(key)) {
                this.config._stopCartFightTcin = key;
                this.activeFights.delete(key);
                this.resetTcinPurchaseState(key);
                logger.warn(`[CONFIG] Stopped fight for removed TCIN ${key}`);
            }
        }

        if (this.apiService) this.apiService.config = this.config;
        if (this.cartService) {
            this.cartService.config = this.config;
            if (this.cartService.apiService) this.cartService.apiService.config = this.config;
            if (this.cartService.browserService) this.cartService.browserService.config = this.config;
        }
        if (this.checkoutService) {
            this.checkoutService.config = this.config;
            if (this.checkoutService.apiService) this.checkoutService.apiService.config = this.config;
            if (this.checkoutService.browserService) this.checkoutService.browserService.config = this.config;
        }

        if (this.monitoringActive) {
            this.scheduleNextPoll();
        }

        logger.info(`Settings reloaded — watching ${this.watchlist.length} item(s), no restart needed`);
    }

    getOrderCount(tcin) {
        return this.orderCounts.get(tcin) || 0;
    }

    ordersComplete(tcin) {
        return this.getOrderCount(tcin) >= this.config.maxOrdersPerTcin;
    }

    resetTcinPurchaseState(tcin) {
        this.cartAcquired.delete(tcin);
        this.cartItems.delete(tcin);
        this.checkoutPending.delete(tcin);
    }

    getCartQtyForTcin(tcin) {
        const key = String(tcin);
        const mapped = this.config.tcinQty?.[key];
        if (mapped != null) {
            const n = parseInt(mapped, 10);
            if (n >= 1) return n;
        }
        return this.config.maxCartQty || 1;
    }

    getCurrentPollInterval() {
        if (this.isCartFightActive()) {
            const fightPoll = this.config.fightPollIntervalMs;
            if (fightPoll === 0) {
                return 300;
            }
            if (fightPoll > 0) {
                return fightPoll;
            }
        }
        if (Date.now() < this.fastPollUntil) {
            return this.config.fastPollIntervalMs || 500;
        }
        return this.config.pollInterval || 5000;
    }

    allowsFightPolling() {
        return this.isCartFightActive() && (this.config.fightPollIntervalMs ?? 5000) > 0;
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

        let ms = this.getCurrentPollInterval();
        if (this.isCartFightActive() && (this.config.fightPollIntervalMs ?? 5000) === 0) {
            ms = 300;
        }

        this.monitoringTimeout = setTimeout(async () => {
            const canPoll = !this.isCartFightActive() || this.allowsFightPolling();
            if (canPoll) {
                await this.runMonitoringPass();
            }
            this.scheduleNextPoll();
        }, ms);
    }

    async runPurchaseRound(tcin) {
        const key = String(tcin);
        if (!this.isOperational()) {
            return false;
        }

        if (this.ordersComplete(tcin)) {
            return false;
        }

        const round = this.getOrderCount(tcin) + 1;
        const max = this.config.maxOrdersPerTcin;
        const cartQty = this.getCartQtyForTcin(tcin);
        logger.warn(`[PURCHASE] Round ${round}/${max} — ${this.formatTcin(tcin)} (qty up to ${cartQty})`);

        this.purchaseInProgress.add(key);
        this.cartFightActive = true;
        this.activateBurstMode();
        try {
            if (!this.isOperational()) {
                return false;
            }

            const cartResult = await this.cartService.addToCart(tcin, cartQty);
            if (!this.isOperational()) {
                return false;
            }
            if (!cartResult.success) {
                if (cartResult.error === 'Item went out of stock') {
                    logger.warn(`[PURCHASE] ${this.formatTcin(tcin)} went OOS during cart fight — will resume if restocked`);
                } else if (cartResult.error === 'Bot shutting down') {
                    logger.warn(`[PURCHASE] Cart fight stopped — bot shutting down`);
                } else {
                    logger.warn(`[PURCHASE] Cart fight ended unexpectedly for ${this.formatTcin(tcin)} — ${cartResult.error || 'unknown'}`);
                }
                this.resetTcinPurchaseState(tcin);
                return false;
            }

            this.cartAcquired.add(key);
            this.cartItems.set(key, cartResult.item);

            if (this.config.autoCheckout && this.session.loggedIn) {
                return await this.attemptCheckout(tcin, cartResult.item);
            }

            if (this.config.autoCheckout && !this.session.loggedIn) {
                logger.warn('Auto checkout skipped — not logged in (item added to guest cart)');
            }

            await this.notifyDiscord(tcin, cartResult.item).catch(err => {
                logger.warn('Discord notification failed', { error: err.message });
            });
            return true;
        } finally {
            this.purchaseInProgress.delete(key);
            this.cartFightActive = this.activeFights.size > 0 || this.purchaseInProgress.size > 0;
        }
    }

    async attemptCheckout(tcin, item) {
        const pending = this.checkoutPending.get(tcin) || { attempts: 0 };
        const round = this.getOrderCount(tcin) + 1;
        const max = this.config.maxOrdersPerTcin;
        let notifiedInCart = pending.attempts > 0;

        while (this.cartAcquired.has(tcin) && !this.ordersComplete(tcin) && this.isOperational()) {
            pending.attempts += 1;
            this.checkoutPending.set(tcin, pending);

            if (pending.attempts === 1) {
                logger.warn(`[CHECKOUT] Starting for ${this.formatTcin(tcin)} (round ${round}/${max}) — not giving up`);
            } else if (pending.attempts % 5 === 0) {
                logger.warn(`[CHECKOUT] Attempt ${pending.attempts} for ${this.formatTcin(tcin)} — still fighting`);
            }

            const checkoutResult = await this.checkoutService.checkout(tcin);

            if (checkoutResult.success) {
                const count = this.getOrderCount(tcin) + 1;
                this.orderCounts.set(tcin, count);
                this.checkoutPending.delete(tcin);
                this.cartAcquired.delete(tcin);
                this.cartItems.delete(tcin);

                const orderRef = checkoutResult.order?.orderNumber || checkoutResult.order?.orderId;
                const orderTag = orderRef ? ` — Order #${orderRef}` : '';
                logger.warn(`[PURCHASE] Purchase ${count} done — ${this.formatTcin(tcin)}${orderTag}`);

                await this.notifyDiscord(tcin, item, checkoutResult.order, null, checkoutResult.method, count, max).catch(err => {
                    logger.warn('Discord notification failed', { error: err.message });
                });

                if (count < max) {
                    logger.warn(`[PURCHASE] Order ${count}/${max} done — next order in ${this.config.repeatOrderDelayMs}ms (same fight loop)`);
                    await this.resetSessionForNextPurchase();
                    await delay(this.config.repeatOrderDelayMs);
                } else {
                    logger.warn(`[PURCHASE] All ${max} purchases done for ${this.formatTcin(tcin)} this session`);
                }

                return true;
            }

            if (!notifiedInCart) {
                await this.notifyDiscord(tcin, item, null, checkoutResult.error, null, round, max).catch(() => {});
                notifiedInCart = true;
            }

            await delay(this.config.checkoutRetryDelayMs || 750);
        }

        return false;
    }

    async handleInStock(tcin) {
        const key = String(tcin);
        if (!this.isOperational()) {
            return;
        }

        if (this.ordersComplete(tcin)) {
            const now = Date.now();
            const lastLogged = this.lastCompleteSkipLog.get(key) || 0;
            if (now - lastLogged >= 30000) {
                logger.info(`${this.formatTcin(tcin)} — all ${this.config.maxOrdersPerTcin} orders complete this session, skipping`);
                this.lastCompleteSkipLog.set(key, now);
            }
            return;
        }

        if (this.purchaseInProgress.has(key)) {
            return;
        }

        if (this.activeFights.has(key)) {
            return;
        }

        logger.warn(`IN STOCK ALERT — ${this.formatTcin(tcin)} — fighting until win or OOS`);
        this.activateFastPoll();
        this.activateBurstMode();

        this.fightStopTcin = null;
        this.config._stopCartFightTcin = null;
        this.activeFights.add(key);
        this.cartFightActive = true;

        const oosWatcher = setInterval(async () => {
            if (!this.apiService || this.fightStopTcin === key) return;
            try {
                const [result] = await this.apiService.checkStockBatch([tcin]);
                if (result) {
                    this.stockStatus.set(key, {
                        inStock: !!result.inStock,
                        reason: result.reason || (result.error ? 'error' : 'unknown'),
                        checkedAt: new Date().toISOString(),
                    });
                    if (!result.inStock) {
                        this.fightStopTcin = key;
                        this.config._stopCartFightTcin = key;
                        logger.warn(`[PURCHASE] ${this.formatTcin(tcin)} went OOS — stopping fight until restock`);
                    }
                }
            } catch {
                // keep fighting on transient stock check errors
            }
        }, this.config.fightStockCheckMs || 2000);

        try {
            while (this.isOperational() && !this.ordersComplete(tcin)) {
                const stock = this.stockStatus.get(key);
                if (!stock?.inStock) {
                    this.fightStopTcin = key;
                    this.config._stopCartFightTcin = key;
                    logger.warn(`[PURCHASE] ${this.formatTcin(tcin)} went OOS — stopping fight until restock`);
                    break;
                }

                if (this.purchaseInProgress.has(key)) {
                    await delay(this.config.cartFightBreathMs || 250);
                    continue;
                }

                if (this.cartAcquired.has(key)) {
                    if (this.config.autoCheckout && this.session.loggedIn) {
                        await this.attemptCheckout(tcin, this.cartItems.get(key));
                        if (this.ordersComplete(tcin)) {
                            break;
                        }
                    } else {
                        logger.warn(`[PURCHASE] ${this.formatTcin(tcin)} in cart — stopping fight (auto checkout off or guest mode)`);
                        break;
                    }
                    await delay(this.config.cartFightBreathMs || 250);
                    continue;
                }

                await this.runPurchaseRound(tcin);
                if (this.ordersComplete(tcin)) {
                    break;
                }

                await delay(this.config.cartFightBreathMs || 250);
            }
        } finally {
            clearInterval(oosWatcher);
            this.activeFights.delete(key);
            this.cartFightActive = this.activeFights.size > 0 || this.purchaseInProgress.size > 0;
            if (this.fightStopTcin === key) {
                this.config._stopCartFightTcin = null;
                this.fightStopTcin = null;
            }
        }
    }

    async notifyDiscord(tcin, item, order = null, checkoutError = null, method = null, round = null, maxRounds = null) {
        if (!this.config.discordWebhook || this.config.discordWebhook.includes('...')) return;

        const label = this.config.tcinLabels?.[String(tcin)];
        const itemLine = item
            ? `${item.title || label || `TCIN ${tcin}`} (qty ${item.quantity})`
            : label ? `${label} (${tcin})` : `TCIN ${tcin}`;

        const roundTag = round && maxRounds ? ` [${round}/${maxRounds}]` : '';

        let content;
        if (order?.orderId) {
            const methodTag = method ? ` via ${method}` : '';
            const totalPart = order.total ? ` — ${order.total}` : '';
            const refPart = order.orderNumber && order.internalId ? `\nRef: ${order.internalId}` : '';
            content = `GangarBot: **ORDER PLACED**${roundTag}${methodTag} — ${itemLine}\nOrder #${order.orderNumber || order.orderId}${totalPart}${refPart}\nhttps://www.target.com/p/-/A-${tcin}`;
        } else if (checkoutError) {
            content = `GangarBot: **In cart**${roundTag} — ${itemLine}\nCheckout failed: ${checkoutError}\nhttps://www.target.com/cart`;
        } else {
            content = `GangarBot: **${itemLine}** verified in cart!\nhttps://www.target.com/p/-/A-${tcin}`;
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

    async runMonitoringPass() {
        if (this.monitoringPassRunning) return;
        if (this.isCartFightActive() && !this.allowsFightPolling()) return;
        this.monitoringPassRunning = true;

        try {
            this.config._isFastPoll = Date.now() < this.fastPollUntil;
            this.config._burstUntil = this.burstUntil;
            const results = await this.apiService.checkStockBatch(this.watchlist);
            this.lastPassAt = new Date().toISOString();
            this.passCount += 1;

            for (const r of results) {
                const key = String(r.tcin);
                const wasInStock = this.stockStatus.get(key)?.inStock;
                this.stockStatus.set(key, {
                    inStock: !!r.inStock,
                    reason: r.reason || (r.error ? 'error' : 'unknown'),
                    checkedAt: this.lastPassAt,
                });

                if (!r.inStock && this.activeFights.has(key)) {
                    this.fightStopTcin = key;
                    this.config._stopCartFightTcin = key;
                    if (wasInStock) {
                        logger.warn(`[PURCHASE] ${this.formatTcin(r.tcin)} went OOS (watchlist poll) — stopping fight until restock`);
                    }
                }
            }

            const inStockItems = this.sortByPriority(
                results.filter(r => r.inStock).map(r => r.tcin)
            ).map(tcin => results.find(r => String(r.tcin) === String(tcin))).filter(Boolean);

            if (inStockItems.length) {
                this.activateFastPoll();
                for (const r of inStockItems) {
                    if (!this.isOperational()) break;
                    const key = String(r.tcin);
                    if (this.activeFights.has(key) || this.ordersComplete(r.tcin)) continue;
                    this.handleInStock(r.tcin).catch(err => {
                        logger.error('In-stock handler error', { tcin: key, error: err.message });
                    });
                }
            }
        } catch (error) {
            logger.error('Monitoring pass error', { error: error.message });
        } finally {
            this.monitoringPassRunning = false;
        }
    }

    async startMonitoring() {
        await this.init();
        logger.info('GangarBot ready — stock: Redsky API | cart fight: API + browser click + node (parallel)');

        if (this.session.loggedIn) {
            logger.info('Account: logged in to Target');
            if (this.config.autoCheckout) {
                logger.warn('Auto checkout ENABLED — checkout API (browser fallback if blocked)');
            }
        } else {
            logger.warn('Account: guest mode (cart will not appear in your Target account)');
            if (this.config.autoCheckout) {
                logger.warn('Auto checkout disabled until you log in');
            }
        }

        const qtySummary = this.watchlist.map(t => `${this.formatTcin(t)}×${this.getCartQtyForTcin(t)}`).join(', ');
        logger.info(`Watching ${this.watchlist.length} TCIN(s): ${qtySummary}`);
        logger.info(`Poll interval: ${this.config.pollInterval}ms (fast: ${this.config.fastPollIntervalMs}ms when in stock)`);
        logger.info(`Orders per item: ${this.config.maxOrdersPerTcin} | Checkout retries: ${this.config.checkoutMaxRetries} | Fight poll: ${this.config.fightPollIntervalMs ?? 5000}ms`);
        if ((this.config.tcinPriority || []).length) {
            logger.info(`Priority TCINs: ${this.config.tcinPriority.join(', ')}`);
        }

        await this.prewarmWatchlist();
        this.monitoringActive = true;
        await this.runMonitoringPass();
        this.scheduleNextPoll();
    }

    async shutdown() {
        this.shuttingDown = true;
        this.config._shuttingDown = true;
        this.monitoringActive = false;
        if (this.monitoringTimeout) {
            clearTimeout(this.monitoringTimeout);
            this.monitoringTimeout = null;
        }

        const deadline = Date.now() + 60000;
        while (Date.now() < deadline) {
            const busy =
                this.monitoringPassRunning ||
                this.activeFights.size > 0 ||
                this.purchaseInProgress.size > 0 ||
                (this.cartService && !this.cartService.isIdle()) ||
                (this.checkoutService && !this.checkoutService.isIdle());
            if (!busy) break;
            await delay(100);
        }

        for (const key of [...this.activeFights]) {
            this.config._stopCartFightTcin = key;
        }

        await this.session.shutdown();
        logger.info('Bot stopped');
    }

    getWatchlistStatus() {
        return this.watchlist.map((tcin) => {
            const key = String(tcin);
            const stock = this.stockStatus.get(key) || { inStock: false, reason: 'pending' };
            const orders = this.getOrderCount(key);
            const ordersMax = this.config.maxOrdersPerTcin;
            let phase = 'watching';
            if (this.ordersComplete(key)) phase = 'done';
            else if (this.purchaseInProgress.has(key)) phase = 'buying';
            else if (this.checkoutPending.has(key)) phase = 'checkout';
            else if (this.cartAcquired.has(key)) phase = 'in_cart';
            else if (stock.inStock) phase = 'in_stock';

            return {
                tcin: key,
                label: this.config.tcinLabels?.[key] || '',
                qty: this.getCartQtyForTcin(key),
                stockInStock: !!stock.inStock,
                stockReason: stock.reason || 'unknown',
                orders,
                ordersMax,
                phase,
                cartQty: this.cartItems.get(key)?.quantity || null,
                checkoutAttempts: this.checkoutPending.get(key)?.attempts || 0,
            };
        });
    }

    getRuntimeStatus() {
        return {
            watchlist: this.watchlist,
            watchlistStatus: this.getWatchlistStatus(),
            loggedIn: this.session?.loggedIn ?? false,
            autoCheckout: this.config.autoCheckout,
            tcinQty: this.config.tcinQty || {},
            tcinLabels: this.config.tcinLabels || {},
            maxCartQty: this.config.maxCartQty,
            maxOrdersPerTcin: this.config.maxOrdersPerTcin,
            passCount: this.passCount,
            lastPassAt: this.lastPassAt,
            cartAcquired: [...this.cartAcquired],
            checkoutPending: [...this.checkoutPending.keys()],
            orderCounts: Object.fromEntries(this.orderCounts),
            fastPollActive: Date.now() < this.fastPollUntil,
            currentPollIntervalMs: this.getCurrentPollInterval(),
            cartFightActive: this.isCartFightActive(),
            fightPollIntervalMs: this.config.fightPollIntervalMs ?? 5000,
            activeFights: [...this.activeFights],
            fastPollUntil: this.fastPollUntil ? new Date(this.fastPollUntil).toISOString() : null,
        };
    }
}

module.exports = GangarBot;
