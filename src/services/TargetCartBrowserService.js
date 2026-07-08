const logger = require('../utils/logger');
const { delay } = require('../utils/retry');

class TargetCartBrowserService {
    constructor(session, config, apiService) {
        this.session = session;
        this.config = config;
        this.apiService = apiService;
        this.fightPage = null;
    }

    async getFightPage() {
        await this.session.ensureBrowserAlive();
        if (this.fightPage && !this.fightPage.isClosed()) {
            return this.fightPage;
        }
        this.fightPage = await this.session.browser.newPage();
        await this.fightPage.setExtraHTTPHeaders({ 'Accept-Language': 'en-US,en;q=0.9' });
        return this.fightPage;
    }

    productUrl(tcin) {
        return `https://www.target.com/p/-/A-${tcin}`;
    }

    isCancelled(fight) {
        return !!fight?.cancelled || !!this.config._shuttingDown;
    }

    async clickAddToCartButton(page) {
        return page.evaluate(() => {
            const selectors = [
                '[data-test="addToCartButton"]',
                '[data-test="shipItButton"]',
                '#addToCartOrRegistry',
                'button[data-test="@web/AddToCartButton/Button"]',
                'button[aria-label*="Add to cart"]',
                'button[aria-label*="Add to Cart"]',
            ];
            for (const sel of selectors) {
                const el = document.querySelector(sel);
                if (el && el.offsetParent !== null && !el.disabled) {
                    el.click();
                    return sel;
                }
            }
            const buttons = [...document.querySelectorAll('button, [role="button"]')];
            for (const el of buttons) {
                const text = (el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
                if (/^add to cart/.test(text) && !el.disabled && el.offsetParent !== null) {
                    el.click();
                    return `text:${text.slice(0, 24)}`;
                }
            }
            return null;
        }).catch(() => null);
    }

    async spamClickAdd(tcin, targetQty, fight) {
        const page = await this.getFightPage();
        const verifyPage = await this.session.getCheckoutPage();
        const deadline = Date.now() + (this.config.browserCartFightMs || 18000);
        let clicks = 0;

        await page.goto(this.productUrl(tcin), {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});

        if (this.config.cartWarmupMs > 0) {
            await delay(Math.min(this.config.cartWarmupMs, 300));
        }

        await this.apiService.selectShippingOnProductPage(page);

        while (!this.isCancelled(fight) && Date.now() < deadline) {
            const clicked = await this.clickAddToCartButton(page);
            if (clicked) {
                clicks += 1;
                if (clicks === 1 || clicks % 5 === 0) {
                    logger.warn(`[CART] Browser click #${clicks} on TCIN ${tcin} (${clicked})`);
                }
                await delay(this.config.browserCartClickMs || 250);
                try {
                    const verification = await this.apiService.verifyCartContains(verifyPage, tcin);
                    return { method: 'browser', verification, clicks };
                } catch {
                    // keep spamming
                }
            }
            await delay(this.config.browserCartClickMs || 250);
        }

        throw new Error(`Browser add timed out after ${clicks} click(s)`);
    }
}

module.exports = TargetCartBrowserService;
