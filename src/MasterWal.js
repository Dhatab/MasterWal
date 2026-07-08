const logger = require('./utils/logger');
const { delay } = require('./utils/retry');

const SessionService = require('./services/SessionService');
const WalmartApiService = require('./services/WalmartApiService');
const WalmartQueueService = require('./services/WalmartQueueService');
const { buildProductUrl } = require('./services/walmartProduct');

class MasterWal {
    constructor(config) {
        this.config = config;
        this.watchlist = config.itemIds;
        this.session = new SessionService(config);
        this.apiService = null;
        this.queueService = null;
        this.monitoringPassRunning = false;
        this.monitoringActive = false;
        this.monitoringTimeout = null;
        this.stockStatus = new Map();
        this.alertedItems = new Set();
        this.queueOpenedItems = new Set();
        this.lastPassAt = null;
        this.passCount = 0;
        this.fastPollUntil = 0;
        this.shuttingDown = false;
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
            throw new Error('No item IDs configured. Add at least one Walmart item ID in the dashboard.');
        }

        for (const itemId of this.watchlist) {
            const maxPrice = this.config.itemMaxPrices?.[String(itemId)];
            if (maxPrice == null) {
                throw new Error(`Max price required for item ${itemId} — set it in Product Settings`);
            }
        }

        await this.session.bootstrap();
        if (!this.session.loggedIn) {
            throw new Error('Walmart login required — sign in via Chrome and try again');
        }

        this.apiService = new WalmartApiService(this.session, this.config);
        this.queueService = new WalmartQueueService(this.session, this.config);
    }

    applyConfig(newConfig) {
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
                this.queueService?.resetItem(itemId);
            }
        }

        if (this.apiService) this.apiService.config = this.config;
        if (this.queueService) this.queueService.config = this.config;

        if (this.monitoringActive) {
            this.scheduleNextPoll();
        }

        logger.info(`Settings reloaded — watching ${this.watchlist.length} item(s), no restart needed`);
    }

    getCurrentPollInterval() {
        if (Date.now() < this.fastPollUntil) {
            return this.config.fastPollIntervalMs || 500;
        }
        return this.config.pollInterval || 5000;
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

        const ms = this.getCurrentPollInterval();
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
        const url = buildProductUrl(itemId);

        let content;
        if (queueResult?.queueClicked) {
            content = `MasterWal: **QUEUE JOIN CLICKED** — ${itemLine}${pricePart}\nSold by Walmart\n${url}`;
        } else if (queueResult?.opened) {
            content = `MasterWal: **WALMART IN STOCK — PAGE OPENED** — ${itemLine}${pricePart}\nJoin the queue in Chrome if shown.\n${url}`;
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

    async handleInStock(itemId, result) {
        const key = String(itemId);
        if (!this.isOperational()) return;
        if (this.queueOpenedItems.has(key)) return;

        this.queueOpenedItems.add(key);
        this.activateFastPoll();

        const isNewAlert = !this.alertedItems.has(key);
        if (isNewAlert) {
            this.alertedItems.add(key);
            logger.warn(`WALMART HIT — ${this.formatItem(itemId)} — opening queue now`);
        }

        let queueResult = null;
        if (this.config.autoOpenQueue !== false) {
            queueResult = await this.queueService.openProductForQueue(itemId);
            if (!queueResult.opened) {
                this.queueOpenedItems.delete(key);
                this.queueService.resetItem(itemId);
            }
        }

        if (isNewAlert && this.config.discordWebhook && !this.config.discordWebhook.includes('...')) {
            await this.notifyDiscord(itemId, result, queueResult).catch(err => {
                logger.warn('Discord notification failed', { error: err.message });
            });
        }
    }

    async runMonitoringPass() {
        if (this.monitoringPassRunning) return;
        this.monitoringPassRunning = true;

        try {
            this.config._isFastPoll = Date.now() < this.fastPollUntil;
            const results = await this.apiService.checkStockBatch(this.watchlist);
            this.lastPassAt = new Date().toISOString();
            this.passCount += 1;

            for (const r of results) {
                const key = String(r.itemId);
                const wasEligible = this.stockStatus.get(key)?.eligible;
                this.stockStatus.set(key, {
                    eligible: !!r.eligible,
                    inStock: !!r.inStock,
                    reason: r.reason || (r.error ? 'error' : 'unknown'),
                    name: r.name || '',
                    price: r.price || null,
                    sellerName: r.sellerName || '',
                    walmartSeller: !!r.walmartSeller,
                    maxPrice: r.maxPrice ?? this.config.itemMaxPrices?.[key] ?? null,
                    checkedAt: this.lastPassAt,
                });

                if (!r.eligible && wasEligible) {
                    this.alertedItems.delete(key);
                    this.queueOpenedItems.delete(key);
                    this.queueService?.resetItem(key);
                }
            }

            const hits = results.filter(r => r.eligible && !this.queueOpenedItems.has(String(r.itemId)));

            if (hits.length) {
                this.activateFastPoll();
                for (const result of hits) {
                    if (!this.isOperational()) break;
                    this.handleInStock(result.itemId, result).catch(err => {
                        logger.error('In-stock handler error', { itemId: result.itemId, error: err.message });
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
        logger.info('MasterWal ready — Walmart seller + max price filter | parallel monitor | queue: Chrome tab');
        logger.info(`Account: ${this.maskEmail(this.config.walmartEmail)}`);

        const watchSummary = this.watchlist.map(t => {
            const max = this.config.itemMaxPrices?.[String(t)];
            return `${this.formatItem(t)} max $${max}`;
        }).join(', ');
        logger.info(`Watching ${this.watchlist.length} item(s) in parallel: ${watchSummary}`);
        logger.info(`Poll interval: ${this.config.pollInterval}ms (fast: ${this.config.fastPollIntervalMs}ms on Walmart hits)`);
        if (this.config.autoOpenQueue !== false) {
            logger.info('Auto open queue: ON — opens product page immediately on Walmart MSRP hits');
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

        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            const busy =
                this.monitoringPassRunning ||
                (this.queueService && !this.queueService.isIdle());
            if (!busy) break;
            await delay(100);
        }

        await this.session.shutdown();
        logger.info('Bot stopped');
    }

    getWatchlistStatus() {
        return this.watchlist.map((itemId) => {
            const key = String(itemId);
            const stock = this.stockStatus.get(key) || { eligible: false, inStock: false, reason: 'pending' };
            let phase = 'watching';
            if (this.queueOpenedItems.has(key)) phase = 'queue_opened';
            else if (stock.eligible) phase = 'walmart_hit';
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
        };
    }
}

module.exports = MasterWal;
