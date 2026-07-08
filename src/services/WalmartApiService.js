const logger = require('../utils/logger');
const { evaluateOffer } = require('./walmartProduct');

class WalmartApiService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this.lastLoggedStock = new Map();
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

    logResult(itemId, result) {
        const key = String(itemId);
        const signature = `${!!result.eligible}:${result.reason || 'unknown'}:${result.sellerName || ''}:${result.price ?? ''}`;
        if (this.lastLoggedStock.get(key) === signature) return;
        this.lastLoggedStock.set(key, signature);

        const name = this.formatItem(itemId);
        const fastPoll = !!this.config._isFastPoll;
        const pricePart = result.price != null ? ` @ $${result.price}` : '';

        if (result.eligible) {
            logger.warn(`WALMART IN STOCK - ${name}${pricePart}`);
            return;
        }

        if (fastPoll) return;

        if (result.reason === 'third_party_seller') {
            logger.info(`3rd party only - ${name} — ${result.sellerName || 'unknown seller'}${pricePart}`);
        } else if (result.reason === 'price_above_max') {
            logger.info(`Walmart listed high - ${name}${pricePart} (max $${result.maxPrice})`);
        } else if (result.inStock) {
            logger.info(`Skip - ${name} (${result.reason})${pricePart}`);
        } else {
            logger.info(`OOS - ${name} (${result.reason})`);
        }
    }

    async fetchProductPage(itemId, page = null) {
        const worker = page || await this.session.getApiWorkerPage();
        const url = `https://www.walmart.com/ip/${itemId}`;

        const response = await worker.goto(url, {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(err => ({ ok: () => false, status: () => 0, text: async () => err.message }));

        if (!response?.ok?.()) {
            const status = response?.status?.() || 'error';
            throw new Error(`Product page HTTP ${status}`);
        }

        const { extractProductFromNextData } = require('./walmartProduct');
        const html = await worker.content();
        const product = extractProductFromNextData(html);
        if (!product) {
            throw new Error('Could not parse __NEXT_DATA__ from product page');
        }

        return product;
    }

    async checkStockOne(itemId, page = null) {
        const key = String(itemId);
        const maxPrice = this.getMaxPrice(key);

        try {
            const product = await this.fetchProductPage(itemId, page);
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
            };
            this.logResult(itemId, result);
            return result;
        } catch (error) {
            const result = {
                itemId: key,
                eligible: false,
                inStock: false,
                reason: 'error',
                error: error.message,
                maxPrice,
            };
            this.logResult(itemId, result);
            return result;
        }
    }

    async checkStockBatch(itemIds) {
        if (this.config._shuttingDown) return [];

        await this.session.ensureBrowserAlive();

        return Promise.all(itemIds.map(async (itemId) => {
            let page = null;
            try {
                page = await this.session.browser.newPage();
                await page.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
                return await this.checkStockOne(itemId, page);
            } finally {
                if (page) await page.close().catch(() => {});
            }
        }));
    }
}

module.exports = WalmartApiService;
