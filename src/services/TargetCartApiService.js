const logger = require('../utils/logger');
const { delay, isAuthDeniedError, isQuantityLimitError, retryAsync } = require('../utils/retry');
const { API_KEY, CART_PAGE_API_KEY, CART_PAGE_FIELDS, CART_FIELDS, browserFetch, nodeFetchWithSession, parseJsonSafe } = require('./targetApiClient');
const {
    registerGuestSession,
    getCartItemChannel,
    cartIsCheckoutReady,
} = require('./targetCartSession');
const {
    SHIPPING_FULFILLMENT_PAYLOAD,
    cartItemIsShipped,
    describeFulfillment,
} = require('./targetFulfillment');

class TargetCartApiService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
    }

    productUrl(tcin) {
        return `https://www.target.com/p/-/A-${tcin}`;
    }

    async getCartPage() {
        if (this.session.loggedIn) {
            return this.session.getCheckoutPage();
        }
        return this.session.getApiWorkerPage();
    }

    async fetchCart(page) {
        const loggedIn = this.session.loggedIn;
        const key = loggedIn ? CART_PAGE_API_KEY : API_KEY;
        const fields = loggedIn ? CART_PAGE_FIELDS : CART_FIELDS;
        const url = `https://carts.target.com/web_checkouts/v1/cart?cart_type=REGULAR&field_groups=${fields}&key=${key}`;
        const response = await browserFetch(page, {
            url,
            method: 'GET',
            referer: 'https://www.target.com/cart',
        });

        if (!response.ok) {
            throw new Error(`Cart fetch HTTP ${response.status}: ${response.text.slice(0, 200)}`);
        }

        return JSON.parse(response.text);
    }

    findCartItem(cartData, tcin) {
        const items = cartData?.cart_items || cartData?.items || [];
        const tcinStr = String(tcin);
        return items.find(item =>
            String(item.tcin) === tcinStr ||
            String(item?.cart_item?.tcin) === tcinStr ||
            String(item?.item?.tcin) === tcinStr
        );
    }

    describeCartItem(item, fallbackTitle = null) {
        const description =
            item?.item?.product_description?.title ||
            item?.item?.product_description?.downstream_description ||
            item?.item?.item?.product_description?.title ||
            item?.product_description?.title ||
            item?.description ||
            item?.item?.description ||
            fallbackTitle ||
            'Unknown item';

        const price =
            item?.price?.formatted_current_price ||
            item?.item?.price?.formatted_current_price ||
            item?.unit_price ||
            item?.item?.unit_price ||
            null;

        return {
            tcin: item.tcin || item?.cart_item?.tcin || item?.item?.tcin,
            quantity: item.quantity,
            title: description,
            price,
        };
    }

    async removeCartItem(page, cartItem) {
        const cartItemId = cartItem?.cart_item_id || cartItem?.id;
        if (!cartItemId) {
            throw new Error('Cannot remove cart item — missing cart_item_id');
        }

        const url = `https://carts.target.com/web_checkouts/v1/cart_items/${cartItemId}?cart_type=REGULAR&field_groups=${CART_PAGE_FIELDS}&key=${CART_PAGE_API_KEY}`;
        return browserFetch(page, {
            url,
            method: 'DELETE',
            referer: 'https://www.target.com/cart',
        });
    }

    async syncLoggedInCart(page) {
        await page.goto('https://www.target.com/cart', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        await delay(2500);

        const registerRes = await registerGuestSession(page, this.config, { loggedIn: true });
        if (!registerRes.ok) {
            logger.warn(`[CART] Guest sync failed (HTTP ${registerRes.status})`);
            return null;
        }

        const cartData = parseJsonSafe(registerRes.text);
        const ready = cartIsCheckoutReady(cartData);
        logger.warn(`[CART] Guest sync${ready ? ' OK' : ' — cart not checkout-ready'} (guest_registered=${cartData?.guest_registered ?? 'unknown'})`);
        return cartData;
    }

    cartItemNeedsRefresh(item) {
        if (!this.session.loggedIn || !item) return false;
        const channel = getCartItemChannel(item);
        return channel && channel !== '90';
    }

    async updateCartItemQuantity(page, cartItem, quantity) {
        const cartItemId = cartItem?.cart_item_id || cartItem?.id;
        if (!cartItemId) {
            throw new Error('Cannot update quantity — missing cart_item_id');
        }

        const loggedIn = this.session.loggedIn;
        const url = `https://carts.target.com/web_checkouts/v1/cart_items/${cartItemId}?cart_type=REGULAR&field_groups=${CART_PAGE_FIELDS}&key=${CART_PAGE_API_KEY}`;
        return browserFetch(page, {
            url,
            method: 'PUT',
            body: {
                cart_type: 'REGULAR',
                channel_id: loggedIn ? '90' : '10',
                cart_item: {
                    cart_item_id: String(cartItemId),
                    quantity,
                    fulfillment: SHIPPING_FULFILLMENT_PAYLOAD,
                },
            },
            referer: 'https://www.target.com/cart',
        });
    }

    async maximizeCartQuantity(page, tcin, targetQty) {
        const cartData = await retryAsync(async () => this.fetchCart(page), {
            maxAttempts: 4,
            baseDelayMs: 300,
        });
        const item = this.findCartItem(cartData, tcin);
        if (!item) return cartData;

        const currentQty = Number(item.quantity) || 1;
        if (currentQty >= targetQty) {
            logger.warn(`[CART] Qty already at max allowed in cart (${currentQty})`);
            return cartData;
        }

        logger.warn(`[CART] Bumping qty from ${currentQty} → target ${targetQty}`);

        for (let qty = targetQty; qty > currentQty; qty--) {
            const res = await this.updateCartItemQuantity(page, item, qty);
            if (res.ok) {
                logger.warn(`[CART] Qty set to ${qty}`);
                return parseJsonSafe(res.text) || this.fetchCart(page);
            }
            if (isQuantityLimitError(res.text) || res.status === 400) {
                logger.warn(`[CART] Qty ${qty} rejected — trying lower`);
                continue;
            }
            throw new Error(`Qty update HTTP ${res.status}: ${res.text.slice(0, 200)}`);
        }

        logger.warn(`[CART] Could not exceed qty ${currentQty} — store limit may apply`);
        return cartData;
    }

    async addWithQuantityFallback(page, tcin, targetQty, warmedProductRef, fight = null) {
        for (let qty = targetQty; qty >= 1; qty--) {
            const response = await this.postAddToCart(page, tcin, qty);
            if (response.ok) {
                if (qty < targetQty) {
                    logger.warn(`[CART] Added qty ${qty} (max allowed below target ${targetQty})`);
                }
                return response;
            }

            if (isQuantityLimitError(response.text) && qty > 1) {
                logger.warn(`[CART] Add qty ${qty} rejected — retrying with ${qty - 1}`);
                continue;
            }

            const err = new Error(`Add to cart HTTP ${response.status}: ${response.text.slice(0, 200)}`);
            if (isAuthDeniedError(response.text) || response.status === 401) {
                logger.warn('[CART] Auth blocked during add');
                if (fight) fight.authBlocks = (fight.authBlocks || 0) + 1;
            }
            throw err;
        }

        throw new Error(`Add to cart failed for all quantities 1-${targetQty}`);
    }

    async selectShippingOnProductPage(page) {
        const selected = await page.evaluate(() => {
            const selectors = [
                '[data-test="fulfillment-option-shipping"]',
                '[data-test="shippingButton"]',
                '[data-test="shipItButton"]',
                'button[aria-label*="Ship it"]',
                'button[aria-label*="Ship"]',
            ];
            for (const sel of selectors) {
                const el = document.querySelector(sel);
                if (el && el.offsetParent !== null && !el.disabled) {
                    el.click();
                    return sel;
                }
            }
            const clickables = [...document.querySelectorAll('button, label, [role="radio"], [role="tab"]')];
            for (const el of clickables) {
                const text = (el.textContent || el.getAttribute('aria-label') || '').trim().toLowerCase();
                if (/^ship\b|^ship it|^shipping$/.test(text) && !/pickup|delivery|drive/.test(text)) {
                    el.click();
                    return `text:${text.slice(0, 20)}`;
                }
            }
            for (const radio of document.querySelectorAll('input[type="radio"]')) {
                const label = (radio.labels?.[0]?.textContent || radio.getAttribute('aria-label') || '').toLowerCase();
                if (label.includes('ship') && !label.includes('pickup') && !label.includes('delivery')) {
                    radio.click();
                    return 'radio-shipping';
                }
            }
            return null;
        }).catch(() => null);

        if (selected) {
            logger.warn(`[CART] Selected ship-to-home on product page (${selected})`);
            await delay(400);
        } else {
            logger.warn('[CART] Ship option not found on PDP — will verify fulfillment after add');
        }
    }

    async switchCartItemToShipping(page, cartItem) {
        const cartItemId = cartItem?.cart_item_id || cartItem?.id;
        if (!cartItemId) {
            throw new Error('Cannot switch fulfillment — missing cart_item_id');
        }

        const url = `https://carts.target.com/web_checkouts/v1/cart_items/${cartItemId}?cart_type=REGULAR&field_groups=${CART_PAGE_FIELDS}&key=${CART_PAGE_API_KEY}`;
        return browserFetch(page, {
            url,
            method: 'PUT',
            body: {
                cart_type: 'REGULAR',
                channel_id: '90',
                cart_item: {
                    cart_item_id: String(cartItemId),
                    fulfillment: SHIPPING_FULFILLMENT_PAYLOAD,
                },
            },
            referer: 'https://www.target.com/cart',
        });
    }

    async ensureCartItemShipped(page, tcin) {
        const cartData = await this.fetchCart(page);
        const item = this.findCartItem(cartData, tcin);
        if (!item) {
            throw new Error(`TCIN ${tcin} not in cart for fulfillment check`);
        }

        if (cartItemIsShipped(item)) {
            logger.warn(`[CART] Fulfillment confirmed: ship (${describeFulfillment(item)})`);
            return cartData;
        }

        logger.warn(`[CART] Item is ${describeFulfillment(item)} — switching to ship-to-home`);
        const switchRes = await this.switchCartItemToShipping(page, item);
        if (!switchRes.ok) {
            throw new Error(`Fulfillment switch HTTP ${switchRes.status}: ${switchRes.text.slice(0, 200)}`);
        }

        const updated = parseJsonSafe(switchRes.text) || await this.fetchCart(page);
        const updatedItem = this.findCartItem(updated, tcin);
        if (!updatedItem || !cartItemIsShipped(updatedItem)) {
            throw new Error(`TCIN ${tcin} is still not ship-to-home (${describeFulfillment(updatedItem)})`);
        }

        logger.warn(`[CART] Switched to ship-to-home (${describeFulfillment(updatedItem)})`);
        return updated;
    }

    async postAddToCartViaNode(page, tcin, quantity, { referer } = {}) {
        const loggedIn = this.session.loggedIn;
        const channelId = loggedIn ? '90' : '10';
        const apiKey = loggedIn ? CART_PAGE_API_KEY : API_KEY;
        const fields = loggedIn ? CART_PAGE_FIELDS : CART_FIELDS;

        const payload = {
            cart_item: {
                item_channel_id: channelId,
                tcin: String(tcin),
                quantity,
                fulfillment: SHIPPING_FULFILLMENT_PAYLOAD,
            },
            cart_type: 'REGULAR',
            channel_id: channelId,
            shopping_context: 'DIGITAL',
            fulfillment: SHIPPING_FULFILLMENT_PAYLOAD,
        };

        const url = `https://carts.target.com/web_checkouts/v1/cart_items?field_groups=${fields}&key=${apiKey}`;
        return nodeFetchWithSession(page, {
            url,
            method: 'POST',
            body: payload,
            referer: referer || this.productUrl(tcin),
            apiKey,
        });
    }

    async postAddToCart(page, tcin, quantity, { referer } = {}) {
        const loggedIn = this.session.loggedIn;
        const channelId = loggedIn ? '90' : '10';
        const apiKey = loggedIn ? CART_PAGE_API_KEY : API_KEY;
        const fields = loggedIn ? CART_PAGE_FIELDS : CART_FIELDS;

        const payload = {
            cart_item: {
                item_channel_id: channelId,
                tcin: String(tcin),
                quantity,
                fulfillment: SHIPPING_FULFILLMENT_PAYLOAD,
            },
            cart_type: 'REGULAR',
            channel_id: channelId,
            shopping_context: 'DIGITAL',
            fulfillment: SHIPPING_FULFILLMENT_PAYLOAD,
        };

        const url = `https://carts.target.com/web_checkouts/v1/cart_items?field_groups=${fields}&key=${apiKey}`;
        const productReferer = referer || this.productUrl(tcin);

        return browserFetch(page, {
            url,
            method: 'POST',
            body: payload,
            referer: productReferer,
        });
    }

    async verifyCartContains(page, tcin, fallbackTitle = null) {
        const cartData = await this.fetchCart(page);
        const item = this.findCartItem(cartData, tcin);

        if (!item) {
            const itemCount = (cartData?.cart_items || cartData?.items || []).length;
            throw new Error(`TCIN ${tcin} not found in cart (cart has ${itemCount} item(s))`);
        }

        const details = this.describeCartItem(item, fallbackTitle);
        logger.warn(`Cart verified — ${details.title} (TCIN ${details.tcin}, qty ${details.quantity})${details.price ? ` — ${details.price}` : ''}`);

        return { verified: true, cartData, item: details };
    }

    async warmProductPage(page, tcin) {
        await page.goto(this.productUrl(tcin), {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        if (this.config.cartWarmupMs > 0) {
            await delay(this.config.cartWarmupMs);
        }
        await this.selectShippingOnProductPage(page);
    }

    async recoverFromAuthBlock(page) {
        logger.warn('[CART] Auth blocked — refreshing Target session before retry');
        if (this.session.authService) {
            await this.session.authService.ensureFreshTokens(page).catch(() => {});
        }
        await page.goto('https://www.target.com/cart', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        await delay(600);
        if (this.session.loggedIn) {
            await this.syncLoggedInCart(page).catch(() => {});
        }
    }

    shouldAbortCart(fight) {
        return !!this.config._shuttingDown || !!fight?.cancelled;
    }

    getEffectiveCartRetryDelay() {
        if (this.config._burstUntil && Date.now() < this.config._burstUntil) {
            return this.config.burstCartRetryDelayMs || 200;
        }
        return this.config.cartRetryDelayMs || 750;
    }

    async tryHandleExistingInCart(page, tcin, targetQty) {
        const cartData = await this.fetchCart(page);
        const existing = this.findCartItem(cartData, tcin);
        if (!existing) return null;

        if (this.cartItemNeedsRefresh(existing)) {
            logger.warn(`[CART] Stale channel ${getCartItemChannel(existing)} — removing and re-adding on channel 90`);
            const removeRes = await this.removeCartItem(page, existing);
            if (!removeRes.ok) {
                throw new Error(`Remove stale item HTTP ${removeRes.status}: ${removeRes.text.slice(0, 200)}`);
            }
            await delay(400);
            return null;
        }

        logger.warn(`TCIN ${tcin} already in cart (qty ${existing.quantity}) — syncing session`);
        const synced = await this.syncLoggedInCart(page);
        if (synced && !cartIsCheckoutReady(synced)) {
            logger.warn('[CART] Cart not checkout-ready — removing and re-adding on channel 90');
            const removeRes = await this.removeCartItem(page, existing);
            if (!removeRes.ok) {
                throw new Error(`Remove item HTTP ${removeRes.status}: ${removeRes.text.slice(0, 200)}`);
            }
            await delay(400);
            return null;
        }

        await retryAsync(() => this.ensureCartItemShipped(page, tcin), {
            maxAttempts: 4,
            baseDelayMs: 400,
        });
        await retryAsync(() => this.maximizeCartQuantity(page, tcin, targetQty), {
            maxAttempts: 3,
            baseDelayMs: 500,
        });
        const verification = await this.verifyCartContains(page, tcin);
        return { verification, skipped: true, method: 'existing' };
    }

    async addOnceInFight(page, tcin, targetQty, fight, { skipWarm = false } = {}) {
        if (this.shouldAbortCart(fight)) {
            throw new Error('Cart add aborted');
        }

        if (!skipWarm) {
            await this.warmProductPage(page, tcin);
        }
        const response = await this.addWithQuantityFallback(page, tcin, targetQty, true, fight);
        return { method: 'api', response };
    }

    async addOnceViaNode(page, tcin, targetQty, fight, { skipWarm = false } = {}) {
        if (this.shouldAbortCart(fight)) {
            throw new Error('Cart add aborted');
        }

        if (!skipWarm) {
            await this.warmProductPage(page, tcin);
        }

        for (let qty = targetQty; qty >= 1; qty--) {
            if (this.shouldAbortCart(fight)) {
                throw new Error('Cart add aborted');
            }

            const response = await this.postAddToCartViaNode(page, tcin, qty);
            if (response.ok) {
                if (qty < targetQty) {
                    logger.warn(`[CART] Node add qty ${qty} (max below target ${targetQty})`);
                }
                return { method: 'node', response };
            }

            if (isQuantityLimitError(response.text) && qty > 1) {
                continue;
            }

            const err = new Error(`Node add HTTP ${response.status}: ${response.text.slice(0, 200)}`);
            if (isAuthDeniedError(response.text) || response.status === 401) {
                logger.warn('[CART] Auth blocked during node add');
                if (fight) fight.authBlocks = (fight.authBlocks || 0) + 1;
            }
            throw err;
        }

        throw new Error(`Node add failed for all quantities 1-${targetQty}`);
    }

    async finalizeAfterAdd(page, tcin, targetQty, winner) {
        const loggedIn = this.session.loggedIn;

        if (loggedIn) {
            await retryAsync(() => this.syncLoggedInCart(page), {
                maxAttempts: 3,
                baseDelayMs: 600,
            });
        }

        await retryAsync(() => this.ensureCartItemShipped(page, tcin), {
            maxAttempts: 4,
            baseDelayMs: 400,
        });

        await retryAsync(() => this.maximizeCartQuantity(page, tcin, targetQty), {
            maxAttempts: 3,
            baseDelayMs: 500,
        }).catch(err => {
            logger.warn(`[CART] Qty maximize skipped — ${err.message}`);
        });

        const verification = winner?.verification
            || await retryAsync(async () => this.verifyCartContains(page, tcin), {
                maxAttempts: 5,
                baseDelayMs: 300,
            });

        return {
            addResponse: winner?.response?.text ? parseJsonSafe(winner.response.text) : null,
            verification,
            method: winner?.method || 'api',
        };
    }
}

module.exports = TargetCartApiService;
