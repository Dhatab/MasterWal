const logger = require('../utils/logger');
const { delay } = require('../utils/retry');
const { formatOrderLogLine } = require('./targetApiClient');

const CHECKOUT_SELECTORS = [
    '[data-test="checkout-button"]',
    '[data-test="checkoutButton"]',
    'a[href*="/checkout"]',
    'button[aria-label*="Check out"]',
];

const CONTINUE_SELECTORS = [
    '[data-test="continue-button"]',
    '[data-test="checkoutContinueButton"]',
    'button[data-test="shippingContinueButton"]',
    'button[data-test="paymentContinueButton"]',
];

const PLACE_ORDER_SELECTORS = [
    '[data-test="placeOrderButton"]',
    '[data-test="submitOrder"]',
    'button[data-test="checkoutPlaceOrderButton"]',
];

class TargetCheckoutBrowserService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
        this.browserCheckoutTimeoutMs = config.browserCheckoutTimeoutMs || 120000;
    }

    async clickFirstSelector(page, selectors) {
        for (const selector of selectors) {
            const handle = await page.$(selector);
            if (!handle) continue;
            const visible = await handle.evaluate(el => {
                const style = window.getComputedStyle(el);
                return style.display !== 'none' && style.visibility !== 'hidden' && !el.disabled;
            }).catch(() => false);
            if (!visible) continue;
            await handle.click().catch(() => {});
            return selector;
        }
        return null;
    }

    async clickByText(page, patterns) {
        return page.evaluate((patterns) => {
            const candidates = [...document.querySelectorAll('button, a, input[type="submit"]')];
            for (const pattern of patterns) {
                const re = new RegExp(pattern, 'i');
                const el = candidates.find(node => re.test(node.textContent || node.value || ''));
                if (el && !el.disabled) {
                    el.click();
                    return pattern;
                }
            }
            return null;
        }, patterns);
    }

    async getPageSnapshot(page) {
        return page.evaluate(() => ({
            url: window.location.href,
            title: document.title,
            text: (document.body?.innerText || '').slice(0, 500),
        })).catch(() => ({ url: page.url(), title: '', text: '' }));
    }

    extractOrderFromPage(page) {
        return page.evaluate(() => {
            const url = window.location.href;
            const text = document.body?.innerText || '';
            const urlMatch = url.match(/order[_-]?id[=/-](\d+)/i);
            const textMatch = text.match(/order\s*#?\s*(\d{8,})/i);
            const orderId = urlMatch?.[1] || textMatch?.[1] || null;
            const totalMatch = text.match(/order total[^\d]*(\$[\d,.]+)/i)
                || text.match(/total[^\d]*(\$[\d,.]+)/i);
            return {
                orderId,
                total: totalMatch?.[1] || null,
                url,
                confirmed: /thank you for your order|order confirmed|order placed/i.test(text)
                    || /order_confirmation|co-confirmation/i.test(url),
            };
        });
    }

    async waitForOrderConfirmation(page, timeoutMs) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const state = await this.extractOrderFromPage(page);
            if (state.confirmed || state.orderId) {
                return state;
            }
            await delay(500);
        }
        return null;
    }

    async navigateToCheckout(page) {
        logger.warn('[CHECKOUT] Browser: opening cart');
        await page.goto('https://www.target.com/cart', {
            waitUntil: 'domcontentloaded',
            timeout: 20000,
        }).catch(err => {
            logger.warn(`[CHECKOUT] Browser: cart navigation issue — ${err.message}`);
        });
        await delay(2000);

        let clicked = await this.clickFirstSelector(page, CHECKOUT_SELECTORS);
        if (!clicked) {
            clicked = await this.clickByText(page, ['check out', 'checkout']);
        }

        if (clicked) {
            logger.warn(`[CHECKOUT] Browser: clicked checkout (${clicked})`);
            await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
            await delay(2500);
        }

        if (!page.url().includes('checkout')) {
            logger.warn('[CHECKOUT] Browser: navigating to checkout/start');
            await page.goto('https://www.target.com/checkout/start', {
                waitUntil: 'domcontentloaded',
                timeout: 20000,
            }).catch(err => {
                logger.warn(`[CHECKOUT] Browser: checkout/start issue — ${err.message}`);
            });
            await delay(2500);
        }

        const snap = await this.getPageSnapshot(page);
        logger.warn(`[CHECKOUT] Browser: on ${snap.url}`);
    }

    async fillCvvIfPresent(page, cvv) {
        if (!cvv) return false;

        const filled = await page.evaluate((cvvValue) => {
            const selectors = [
                'input[name*="cvv" i]',
                'input[id*="cvv" i]',
                'input[autocomplete="cc-csc"]',
                'input[data-test*="cvv" i]',
                'input[aria-label*="CVV" i]',
                'input[aria-label*="security code" i]',
            ];
            for (const sel of selectors) {
                const input = document.querySelector(sel);
                if (!input || input.disabled) continue;
                input.focus();
                input.value = cvvValue;
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
                return sel;
            }
            return null;
        }, cvv).catch(() => null);

        if (filled) {
            logger.warn(`[CHECKOUT] Browser: filled CVV (${filled})`);
            await delay(500);
            return true;
        }

        return false;
    }

    async advanceThroughCheckout(page) {
        const deadline = Date.now() + this.browserCheckoutTimeoutMs;
        let step = 0;

        while (Date.now() < deadline) {
            step += 1;
            const state = await this.extractOrderFromPage(page);
            if (state.confirmed || state.orderId) {
                return state;
            }

            const snap = await this.getPageSnapshot(page);
            logger.warn(`[CHECKOUT] Browser step ${step} — ${snap.url}`);

            if (/sign in|create account|enter your email/i.test(snap.text)) {
                throw new Error('Checkout page wants sign-in — re-login in Chrome and retry');
            }

            let clicked = await this.clickFirstSelector(page, PLACE_ORDER_SELECTORS);
            if (!clicked) {
                clicked = await this.clickByText(page, ['place your order', 'place order', 'submit order']);
            }
            if (clicked) {
                logger.warn(`[CHECKOUT] Browser: place order clicked (${clicked})`);
                const confirmation = await this.waitForOrderConfirmation(page, 45000);
                if (confirmation) return confirmation;
            }

            clicked = await this.clickFirstSelector(page, CONTINUE_SELECTORS);
            if (!clicked) {
                clicked = await this.clickByText(page, [
                    'save and continue',
                    'continue to payment',
                    'continue to review',
                    'continue',
                    'next',
                ]);
            }
            if (clicked) {
                logger.warn(`[CHECKOUT] Browser: continue clicked (${clicked})`);
                await delay(2500);
                await this.fillCvvIfPresent(page, this.config.targetCardCvv);
                continue;
            }

            await this.fillCvvIfPresent(page, this.config.targetCardCvv);

            if (/payment|cvv|card|address|verify|shipping/i.test(snap.text)) {
                if (/cvv|security code/i.test(snap.text) && this.config.targetCardCvv) {
                    const filled = await this.fillCvvIfPresent(page, this.config.targetCardCvv);
                    if (filled) {
                        await delay(1000);
                        continue;
                    }
                }
                throw new Error(`Checkout needs manual input on step ${step} — ${snap.text.slice(0, 120)}`);
            }

            if (step >= 12) {
                throw new Error(`Checkout stuck after ${step} steps at ${snap.url}`);
            }

            await delay(1500);
        }

        throw new Error(`Browser checkout timed out after ${this.browserCheckoutTimeoutMs / 1000}s`);
    }

    async checkout(tcin) {
        const page = await this.session.getCheckoutPage();
        logger.warn('[CHECKOUT] Using browser checkout (Target handles guest registration)');

        await this.navigateToCheckout(page);
        const confirmation = await this.advanceThroughCheckout(page);

        if (!confirmation?.orderId && !confirmation?.confirmed) {
            const snap = await this.getPageSnapshot(page);
            throw new Error(`Order confirmation not detected — last page: ${snap.url}`);
        }

        const order = {
            orderId: confirmation.orderId || 'unknown',
            total: confirmation.total,
        };

        logger.warn(`${formatOrderLogLine(order)} (browser)`);
        return { order, raw: confirmation };
    }
}

module.exports = TargetCheckoutBrowserService;
