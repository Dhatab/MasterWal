const logger = require('../utils/logger');
const { delay, isAuthDeniedError } = require('../utils/retry');
const { firstSuccess } = require('../utils/firstSuccess');
const TargetCartApiService = require('./TargetCartApiService');
const TargetCartBrowserService = require('./TargetCartBrowserService');

class TargetCartService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this.apiService = new TargetCartApiService(session, config);
        this.browserService = new TargetCartBrowserService(session, config, this.apiService);
        this._cartQueue = Promise.resolve();
        this._cartInFlight = 0;
    }

    isIdle() {
        return this._cartInFlight === 0;
    }

    async addToCart(tcin, quantity = 1) {
        if (this.config._shuttingDown) {
            return { success: false, error: 'Bot shutting down' };
        }

        this._cartInFlight += 1;
        const task = this._cartQueue.then(() => this._fightAddToCart(tcin, quantity));
        this._cartQueue = task.catch(() => {});
        try {
            return await task;
        } finally {
            this._cartInFlight -= 1;
        }
    }

    async prewarmProductPages(tcins) {
        const page = await this.apiService.getCartPage();
        for (const tcin of tcins) {
            if (this.config._shuttingDown) break;
            try {
                await this.apiService.warmProductPage(page, tcin);
            } catch (error) {
                logger.warn(`[PREWARM] TCIN ${tcin} — ${error.message}`);
            }
        }
    }

    async _fightAddToCart(tcin, quantity) {
        const targetQty = quantity || this.config.maxCartQty || 1;
        const started = Date.now();
        const loggedIn = this.session.loggedIn;

        logger.warn(`[CART FIGHT] Starting for TCIN ${tcin} (qty up to ${targetQty}) — API + browser + node in parallel`);

        const page = await this.apiService.getCartPage();
        if (loggedIn && this.session.authService) {
            await this.session.authService.ensureFreshTokens(page).catch(() => {});
        }

        try {
            const existing = await this.apiService.tryHandleExistingInCart(page, tcin, targetQty);
            if (existing) {
                logger.warn(`SUCCESS - TCIN ${tcin} already in cart (${existing.method}) in ${Date.now() - started}ms`);
                return { success: true, ...existing.verification, method: existing.method };
            }
        } catch (error) {
            if (!error.message.includes('Remove')) {
                logger.warn(`[CART] Existing cart check failed — continuing fight (${error.message})`);
            } else {
                throw error;
            }
        }

        const fight = { cancelled: false, authBlocks: 0 };

        await this.apiService.warmProductPage(page, tcin);

        let round = 0;

        while (true) {
            round += 1;

            if (this.config._shuttingDown) {
                return { success: false, error: 'Bot shutting down' };
            }

            if (this.config._stopCartFightTcin === String(tcin)) {
                return { success: false, error: 'Item went out of stock' };
            }

            if (round === 1 || round % 10 === 0) {
                logger.warn(`[CART FIGHT] Round ${round} for TCIN ${tcin} — not giving up`);
            }
            if (round > 1) {
                await this.apiService.warmProductPage(page, tcin);
            }

            try {
                const winner = await firstSuccess([
                    this.apiService.addOnceInFight(page, tcin, targetQty, fight, { skipWarm: true }),
                    this.browserService.spamClickAdd(tcin, targetQty, fight),
                    this.apiService.addOnceViaNode(page, tcin, targetQty, fight, { skipWarm: true }),
                ], { signal: fight });

                fight.cancelled = true;
                const finalized = await this.apiService.finalizeAfterAdd(page, tcin, targetQty, winner);
                logger.warn(`SUCCESS - Added TCIN ${tcin} via ${finalized.method} in ${Date.now() - started}ms (${round} round(s))`);
                return { success: true, ...finalized.verification, method: finalized.method };
            } catch (error) {
                const authHit = isAuthDeniedError(error.message) || fight.authBlocks > 0;

                if (authHit) {
                    await this.apiService.recoverFromAuthBlock(page);
                }

                const delayMs = authHit
                    ? (this.config.cartAuthBackoffMs || 500)
                    : this.apiService.getEffectiveCartRetryDelay();
                await delay(delayMs);
            }
        }
    }
}

module.exports = TargetCartService;
