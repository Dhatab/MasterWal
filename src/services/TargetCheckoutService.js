const logger = require('../utils/logger');
const TargetCheckoutApiService = require('./TargetCheckoutApiService');
const TargetCheckoutBrowserService = require('./TargetCheckoutBrowserService');

class TargetCheckoutService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this.apiService = new TargetCheckoutApiService(session, config);
        this.browserService = new TargetCheckoutBrowserService(session, config);
        this._checkoutQueue = Promise.resolve();
        this._checkoutInFlight = 0;
    }

    isIdle() {
        return this._checkoutInFlight === 0;
    }

    async checkout(tcin) {
        if (this.config._shuttingDown) {
            return { success: false, error: 'Bot shutting down' };
        }

        this._checkoutInFlight += 1;
        const task = this._checkoutQueue.then(() => this._checkoutInternal(tcin));
        this._checkoutQueue = task.catch(() => {});
        try {
            return await task;
        } finally {
            this._checkoutInFlight -= 1;
        }
    }

    shouldUseBrowserFallback(error) {
        const msg = error?.message || '';
        return /guest is not registered|guest.*not.*registered|invalid_guest|no authorization header|missing cvv|pin code on payment|cvv.*required|payment needs cvv|pre-checkout http 403|pre-checkout http 5|checkout http 5|service unavailable|failed to fetch|timeout|429|503|502|504/i.test(msg);
    }

    async _checkoutInternal(tcin) {
        if (this.session.loggedIn && this.session.authService) {
            await this.session.authService.ensureFreshTokens().catch(() => {});
        }

        try {
            const result = await this.apiService.checkout(tcin);
            return { success: true, order: result.order, raw: result.raw, method: 'api' };
        } catch (error) {
            if (this.shouldUseBrowserFallback(error)) {
                logger.warn(`API checkout blocked — falling back to browser checkout (${error.message})`);
                try {
                    const result = await this.browserService.checkout(tcin);
                    return { success: true, order: result.order, raw: result.raw, method: 'browser' };
                } catch (browserError) {
                    logger.error(`Browser checkout failed — ${browserError.message}`, { tcin });
                    return { success: false, error: browserError.message };
                }
            }

            logger.error(`Auto checkout failed — ${error.message}`, { tcin });
            return { success: false, error: error.message };
        }
    }
}

module.exports = TargetCheckoutService;
