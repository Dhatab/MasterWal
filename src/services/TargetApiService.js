const logger = require('../utils/logger');
const { buildFulfillmentUrl, normalizeRedskyPayload } = require('./targetRedsky');

class TargetApiService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this.lastLoggedStock = new Map();
        this.lastRedskyFallbackAt = 0;
    }

    logResult(tcin, result) {
        const key = String(tcin);
        const signature = `${!!result.inStock}:${result.reason || 'unknown'}`;
        if (this.lastLoggedStock.get(key) === signature) return;
        this.lastLoggedStock.set(key, signature);

        const label = this.config.tcinLabels?.[key];
        const name = label ? `${key} (${label})` : key;
        const fastPoll = !!this.config._isFastPoll;

        if (result.inStock) {
            logger.warn(`IN STOCK (ship) - ${name}`);
        } else if (fastPoll) {
            // Quiet repeated OOS lines during fast poll — status still updates in dashboard
        } else if (result.reason === 'pickup_only') {
            logger.info(`OOS for shipping - ${name} (pickup only)`);
        } else {
            logger.info(`OOS - ${name} (${result.reason})`);
        }
    }

    parseStockStatus(data) {
        const fulfillment = data?.data?.product?.fulfillment;
        if (!fulfillment) return { inStock: false, reason: 'no_fulfillment_data' };

        const shipping = fulfillment.shipping_options;
        if (shipping?.availability_status === 'IN_STOCK') {
            return { inStock: true, method: 'shipping', fulfillment };
        }

        const shipStatus = shipping?.availability_status || 'UNKNOWN';
        const storeOptions = fulfillment.store_options || [];
        const pickupInStock = storeOptions.some(
            store => store.order_pickup?.availability_status === 'IN_STOCK'
        );
        if (pickupInStock && shipStatus !== 'IN_STOCK') {
            return { inStock: false, reason: 'pickup_only', fulfillment };
        }

        return { inStock: false, reason: shipStatus, fulfillment };
    }

    async fetchRedskyBatch(tcins) {
        const page = await this.session.getApiWorkerPage();
        const url = buildFulfillmentUrl(tcins, this.config);

        const response = await page.evaluate(async (fetchUrl) => {
            const res = await fetch(fetchUrl, {
                method: 'GET',
                headers: { Accept: 'application/json' },
                credentials: 'include',
                referrerPolicy: 'strict-origin-when-cross-origin',
            });
            const text = await res.text();
            return { status: res.status, ok: res.ok, text };
        }, url);

        if (!response.ok) {
            throw new Error(`Redsky HTTP ${response.status}: ${response.text.slice(0, 200)}`);
        }

        const json = JSON.parse(response.text);
        const summaries = json?.data?.product_summaries || [];

        if (summaries.length) {
            return tcins.map(tcin => {
                const summary = summaries.find(s => String(s.tcin) === String(tcin));
                if (!summary?.fulfillment) {
                    return { tcin, error: 'No fulfillment in Redsky response' };
                }
                return {
                    tcin,
                    data: normalizeRedskyPayload({ data: { product_summaries: [summary] } }, tcin),
                };
            });
        }

        if (tcins.length === 1) {
            const data = normalizeRedskyPayload(json, tcins[0]);
            if (!data) return [{ tcin: tcins[0], error: 'No fulfillment in Redsky response' }];
            return [{ tcin: tcins[0], data }];
        }

        throw new Error('Unexpected Redsky batch response shape');
    }

    async checkStockBatch(tcins) {
        const started = Date.now();
        const logTiming = () => {
            if (!this.config._isFastPoll) {
                logger.info(`Stock check completed in ${Date.now() - started}ms`);
            }
        };

        try {
            let captured;
            try {
                captured = await this.fetchRedskyBatch(tcins);
            } catch (firstError) {
                await new Promise(r => setTimeout(r, 250));
                captured = await this.fetchRedskyBatch(tcins);
            }
            logTiming();

            return captured.map(entry => {
                if (entry.error) {
                    logger.error(`Stock check failed for TCIN ${entry.tcin}`, { error: entry.error });
                    return { tcin: entry.tcin, inStock: false, error: entry.error };
                }

                const result = this.parseStockStatus(entry.data);
                if (result.reason === 'no_fulfillment_data') {
                    throw new Error(`Redsky parse failed for TCIN ${entry.tcin}`);
                }
                this.logResult(entry.tcin, result);
                return { tcin: entry.tcin, ...result };
            });
        } catch (error) {
            const now = Date.now();
            if (now - this.lastRedskyFallbackAt > 10000) {
                logger.warn(`Redsky API failed (${Date.now() - started}ms) — falling back to page intercept`, {
                    error: error.message,
                });
                this.lastRedskyFallbackAt = now;
            }
            return this.checkStockBatchViaPage(tcins, started);
        }
    }

    async checkStockBatchViaPage(tcins, started = Date.now()) {
        const captured = await this.session.captureFulfillmentBatch(tcins);
        if (!this.config._isFastPoll) {
            logger.info(`Stock check completed in ${Date.now() - started}ms (page fallback)`);
        }
        return captured.map(entry => {
            if (entry.error) {
                logger.error(`Stock check failed for TCIN ${entry.tcin}`, { error: entry.error });
                return { tcin: entry.tcin, inStock: false, error: entry.error };
            }

            const result = this.parseStockStatus(entry.data);
            this.logResult(entry.tcin, result);
            return { tcin: entry.tcin, ...result };
        });
    }
}

module.exports = TargetApiService;
