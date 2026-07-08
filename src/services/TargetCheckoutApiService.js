const logger = require('../utils/logger');
const { delay, isAuthDeniedError, isRetriableCheckoutError, retryAsync } = require('../utils/retry');
const {
    API_KEY,
    CART_PAGE_API_KEY,
    CART_PAGE_FIELDS,
    CHECKOUT_FIELDS,
    CHECKOUT_START_REFERER,
    browserFetch,
    nodeFetchWithSession,
    parseJsonSafe,
    extractOrderInfo,
    formatOrderLogLine,
    extractCheckoutError,
    extractPaymentInstructionId,
    needsCvvRetry,
} = require('./targetApiClient');
const {
    SHIPPING_FULFILLMENT_PAYLOAD,
    cartItemIsShipped,
    describeFulfillment,
} = require('./targetFulfillment');
const {
    registerGuestSession,
    cartIsCheckoutReady,
} = require('./targetCartSession');

const SHIPPING_FIELDS = 'ADDRESSES%2CCART%2CCART_ITEMS%2CPICKUP_INSTRUCTIONS%2CPROMOTION_CODES%2CSUMMARY';

class TargetCheckoutApiService {
    constructor(session, config) {
        this.session = session;
        this.config = config;
    }

    /** Cart/checkout APIs after login use the cart-page key (DevTools: checkout/start flow). */
    cartCheckoutUrl(path, fields = CHECKOUT_FIELDS) {
        return `https://carts.target.com/web_checkouts/v1/${path}?cart_type=REGULAR&field_groups=${fields}&key=${CART_PAGE_API_KEY}`;
    }

    buildGuestRegistrationBody() {
        const { buildGuestRegistrationBody: buildBody } = require('./targetCartSession');
        return buildBody(this.config, { loggedIn: true });
    }

    cartPageUrl(fields = CART_PAGE_FIELDS) {
        return `https://carts.target.com/web_checkouts/v1/cart?cart_type=REGULAR&field_groups=${fields}&key=${CART_PAGE_API_KEY}`;
    }

    async registerGuestSessionOnCart(page) {
        return registerGuestSession(page, this.config, { loggedIn: true });
    }

    async fetchFullCart(page) {
        const response = await browserFetch(page, {
            url: this.cartCheckoutUrl('cart', CHECKOUT_FIELDS),
            method: 'GET',
            referer: CHECKOUT_START_REFERER,
        });

        if (!response.ok) {
            const json = parseJsonSafe(response.text);
            const message = response.fetchError
                ? `Network error: ${response.text}`
                : extractCheckoutError(response.text, json);
            throw new Error(`Cart fetch HTTP ${response.status}: ${message}`);
        }

        return parseJsonSafe(response.text);
    }

    hasShippingAddress(cartData) {
        const addresses = cartData?.addresses || [];
        if (addresses.some(a => a.selected && a.address_type === 'SHIPPING')) {
            return true;
        }

        const shipping = cartData?.shipping_address || cartData?.shipping_addresses?.[0];
        return Boolean(shipping?.address_line1 || shipping?.address_id);
    }

    hasPayment(cartData) {
        return (cartData?.payment_instructions || []).length > 0;
    }

    pickProfileAddress(cartData) {
        const addresses = cartData?.addresses || [];
        return (
            addresses.find(a => a.selected && a.address_type === 'SHIPPING') ||
            addresses.find(a => a.default && a.address_type === 'SHIPPING') ||
            addresses.find(a => a.address_type === 'SHIPPING') ||
            addresses.find(a => a.default) ||
            addresses[0] ||
            null
        );
    }

    hasConfiguredShipping() {
        return Boolean(
            this.config.shippingAddressLine1 &&
            this.config.shippingCity &&
            this.config.shippingState &&
            this.config.shippingZip
        );
    }

    buildConfiguredShippingAddress() {
        return {
            address: {
                address_line1: this.config.shippingAddressLine1,
                address_line2: this.config.shippingAddressLine2 || '',
                city: this.config.shippingCity,
                state: this.config.shippingState,
                zip_code: this.config.shippingZip,
                country: 'US',
                first_name: this.config.shippingFirstName || '',
                last_name: this.config.shippingLastName || '',
                mobile: this.config.shippingPhone || '',
            },
        };
    }

    buildShippingPayload(address) {
        const src = address?.address || address;
        return {
            cart_type: 'REGULAR',
            address: {
                address_line1: src.address_line1,
                address_line2: src.address_line2 || '',
                address_type: 'SHIPPING',
                city: src.city,
                country: src.country || 'US',
                first_name: src.first_name,
                last_name: src.last_name,
                mobile: src.mobile || src.phone,
                save_as_default: false,
                state: src.state,
                zip_code: src.zip_code,
            },
            selected: true,
            save_to_profile: false,
            skip_verification: true,
        };
    }

    async submitShippingAddress(page, address) {
        const payload = this.buildShippingPayload(address);
        if (!payload.address.address_line1) {
            throw new Error('No usable shipping address on Target account');
        }

        return browserFetch(page, {
            url: `https://carts.target.com/web_checkouts/v1/cart_shipping_addresses?field_groups=${SHIPPING_FIELDS}&key=${CART_PAGE_API_KEY}`,
            method: 'POST',
            body: payload,
            referer: CHECKOUT_START_REFERER,
        });
    }

    async warmCartPage(page) {
        await page.goto('https://www.target.com/cart', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        await delay(800);
    }

    async warmCheckoutPage(page) {
        await page.goto('https://www.target.com/cart', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        await delay(1200);

        const clicked = await page.evaluate(() => {
            const selectors = [
                '[data-test="checkout-button"]',
                '[data-test="checkoutButton"]',
                'a[href*="/checkout"]',
                'button[aria-label*="Check out"]',
            ];
            for (const sel of selectors) {
                const el = document.querySelector(sel);
                if (!el || el.disabled) continue;
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                el.click();
                return sel;
            }
            return null;
        }).catch(() => null);

        if (clicked) {
            await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
            await delay(2000);
            logger.warn(`[CHECKOUT] Opened checkout via cart button (${clicked}) — ${page.url()}`);
        } else {
            await page.goto(CHECKOUT_START_REFERER, {
                waitUntil: 'domcontentloaded',
                timeout: this.config.timeout,
            }).catch(() => {});
            await delay(2000);
            logger.warn('[CHECKOUT] Opened checkout/start directly');
        }
    }

    /** Best-effort account warmup — profile/payment use node fetch to avoid CORS. */
    async loadCheckoutAccountData(page) {
        const calls = [
            {
                label: 'token validation',
                url: 'https://gsp.target.com/gsp/oauth_validations/v3/token_validations',
                method: 'POST',
                body: {},
                useNode: false,
                referer: 'https://www.target.com/cart',
            },
            {
                label: 'profile',
                url: 'https://api.target.com/guest_profile_details/v1/profile_details/profiles?fields=shipt%2Caddress%2Caffiliation%2Cpaid',
                method: 'GET',
                apiKey: CART_PAGE_API_KEY,
                useNode: true,
                referer: 'https://www.target.com/account',
            },
            {
                label: 'payment cards',
                url: 'https://api.target.com/guest_payments/v1/payment_cards',
                method: 'GET',
                apiKey: CART_PAGE_API_KEY,
                useNode: true,
                referer: 'https://www.target.com/account',
            },
        ];

        for (const call of calls) {
            const fetchFn = call.useNode ? nodeFetchWithSession : browserFetch;
            const res = await fetchFn(page, {
                url: call.url,
                method: call.method,
                body: call.body,
                referer: call.referer,
                apiKey: call.apiKey,
            });
            if (!res.ok) {
                const detail = res.fetchError ? res.text : `HTTP ${res.status}`;
                logger.warn(`[CHECKOUT] ${call.label} skipped (${detail})`);
            } else {
                logger.warn(`[CHECKOUT] ${call.label} loaded`);
            }
        }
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

    async ensureShipFulfillment(page, cartData, tcin) {
        const item = this.findCartItem(cartData, tcin);
        if (!item) {
            throw new Error(`TCIN ${tcin} not in cart at checkout`);
        }

        if (cartItemIsShipped(item)) {
            logger.warn(`[CHECKOUT] Ship-to-home confirmed (${describeFulfillment(item)})`);
            return cartData;
        }

        logger.warn(`[CHECKOUT] Cart has ${describeFulfillment(item)} — forcing ship-to-home`);
        const switchRes = await this.switchCartItemToShipping(page, item);
        if (!switchRes.ok) {
            throw new Error(`Cannot switch to shipping — HTTP ${switchRes.status}: ${switchRes.text.slice(0, 200)}`);
        }

        const updated = parseJsonSafe(switchRes.text) || await this.fetchFullCart(page);
        const updatedItem = this.findCartItem(updated, tcin);
        if (!updatedItem || !cartItemIsShipped(updatedItem)) {
            throw new Error(`Checkout blocked — item is not ship-to-home (${describeFulfillment(updatedItem)})`);
        }

        logger.warn(`[CHECKOUT] Fulfillment set to ship (${describeFulfillment(updatedItem)})`);
        return updated;
    }

    async prepareCheckout(page) {
        logger.warn('[CHECKOUT] Registering guest session (store + location)');

        await this.warmCartPage(page);
        await delay(900);

        const registerRes = await this.registerGuestSessionOnCart(page);
        if (!registerRes.ok) {
            const json = parseJsonSafe(registerRes.text);
            const message = extractCheckoutError(registerRes.text, json);
            throw new Error(`Guest registration HTTP ${registerRes.status}: ${message}`);
        }

        let cartData = parseJsonSafe(registerRes.text);
        logger.warn(`[CHECKOUT] Guest session registered (guest_registered=${cartData?.guest_registered ?? 'unknown'})`);

        await this.loadCheckoutAccountData(page);

        await this.warmCheckoutPage(page);

        const postCheckoutRegister = await this.registerGuestSessionOnCart(page);
        if (postCheckoutRegister.ok) {
            const postJson = parseJsonSafe(postCheckoutRegister.text);
            const guestOk = postJson?.guest_registered !== false;
            logger.warn(`[CHECKOUT] Post-checkout guest sync${guestOk ? ' OK' : ' (guest_registered=false)'}`);
            if (postJson) {
                cartData = postJson;
            }
        } else {
            logger.warn(`[CHECKOUT] Post-checkout guest sync skipped (HTTP ${postCheckoutRegister.status})`);
        }

        if (!cartData) {
            cartData = await this.fetchFullCart(page);
        }

        if (!cartIsCheckoutReady(cartData)) {
            logger.warn('[CHECKOUT] Cart not checkout-ready — API may fall back to browser checkout');
        }

        if (this.hasShippingAddress(cartData)) {
            logger.warn('[CHECKOUT] Shipping address on cart');
        } else {
            logger.warn('[CHECKOUT] Saved address not on cart yet — pre-checkout will try account defaults');
        }

        if (this.hasPayment(cartData)) {
            logger.warn('[CHECKOUT] Payment instructions on cart');
        } else {
            logger.warn('[CHECKOUT] Using saved Target payment from account');
        }

        logger.warn('[CHECKOUT] Checkout prep complete — calling pre_checkout');

        return cartData;
    }

    async tryApplyShippingFallback(page, cartData) {
        if (this.hasShippingAddress(cartData)) return cartData;

        let profileAddress = this.pickProfileAddress(cartData);
        let source = 'account';
        if (!profileAddress && this.hasConfiguredShipping()) {
            profileAddress = this.buildConfiguredShippingAddress();
            source = 'dashboard profile';
        }
        if (!profileAddress) {
            throw new Error('No shipping address — add one in the dashboard Profile or on target.com/account');
        }

        logger.warn(`[CHECKOUT] Applying shipping address (${source})`);
        const response = await this.submitShippingAddress(page, profileAddress);

        if (!response.ok) {
            const json = parseJsonSafe(response.text);
            const message = extractCheckoutError(response.text, json);
            if (/ADDRESS_ALREADY_PRESENT/i.test(response.text)) {
                return this.fetchFullCart(page);
            }
            throw new Error(`Shipping address HTTP ${response.status}: ${message}`);
        }

        return parseJsonSafe(response.text) || this.fetchFullCart(page);
    }

    async preCheckout(page) {
        const body = { cart_type: 'REGULAR', channel_id: '90' };

        return browserFetch(page, {
            url: this.cartCheckoutUrl('pre_checkout', CHECKOUT_FIELDS),
            method: 'POST',
            body,
            referer: CHECKOUT_START_REFERER,
        });
    }

    async submitCheckout(page) {
        return browserFetch(page, {
            url: this.cartCheckoutUrl('checkout', CHECKOUT_FIELDS),
            method: 'POST',
            body: { cart_type: 'REGULAR', channel_id: '90' },
            referer: CHECKOUT_START_REFERER,
        });
    }

    parseCheckoutResponse(response) {
        const json = parseJsonSafe(response.text);
        if (!response.ok) {
            const message = extractCheckoutError(response.text, json);
            const err = new Error(`Checkout HTTP ${response.status}: ${message}`);
            err.checkoutJson = json;
            throw err;
        }

        const order = extractOrderInfo(json);
        if (!order?.orderId) {
            const message = extractCheckoutError(response.text, json);
            throw new Error(message || 'Checkout completed but no order ID returned');
        }

        return { order, raw: json };
    }

    needsShippingRetry(message) {
        return /shipping address|address.*required|no address/i.test(message || '');
    }

    paymentInstructionsUrl(instructionId = null) {
        const base = instructionId
            ? `https://carts.target.com/checkout_payments/v1/payment_instructions/${instructionId}`
            : 'https://carts.target.com/checkout_payments/v1/payment_instructions';
        return `${base}?key=${CART_PAGE_API_KEY}`;
    }

    buildCvvPayload(cartData, cvv) {
        const cartId = cartData?.cart_id || cartData?.cart?.cart_id;
        if (!cartId) {
            throw new Error('Cannot submit CVV — cart_id missing from checkout session');
        }

        return {
            cart_id: cartId,
            wallet_mode: 'NONE',
            payment_type: 'CARD',
            card_details: { cvv: String(cvv) },
        };
    }

    async submitPaymentCvv(page, cartData, cvv, instructionId = null) {
        const payload = this.buildCvvPayload(cartData, cvv);
        const url = this.paymentInstructionsUrl(instructionId);
        const method = instructionId ? 'PUT' : 'POST';

        logger.warn(`[CHECKOUT] Submitting card CVV (${method})`);

        return browserFetch(page, {
            url,
            method,
            body: payload,
            referer: CHECKOUT_START_REFERER,
        });
    }

    async ensurePaymentCvv(page, cartData, cvv) {
        if (!cvv) return cartData;

        const instructionId = extractPaymentInstructionId('', cartData);
        const response = await this.submitPaymentCvv(page, cartData, cvv, instructionId);

        if (!response.ok && !/CARD_PAYMENT_EXIST|already present/i.test(response.text)) {
            const json = parseJsonSafe(response.text);
            const message = extractCheckoutError(response.text, json);
            throw new Error(`CVV submit HTTP ${response.status}: ${message}`);
        }

        logger.warn('[CHECKOUT] CVV accepted');
        return parseJsonSafe(response.text) || cartData;
    }

    async retryCheckoutWithCvv(page, cartData, checkoutRes) {
        const cvv = this.config.targetCardCvv;
        if (!cvv) {
            const message = extractCheckoutError(checkoutRes.text, parseJsonSafe(checkoutRes.text));
            throw new Error(`Checkout HTTP ${checkoutRes.status}: ${message}`);
        }

        const instructionId = extractPaymentInstructionId(checkoutRes.text, parseJsonSafe(checkoutRes.text));
        if (!instructionId) {
            throw new Error('Checkout needs CVV but payment instruction id was not found in the error');
        }

        logger.warn(`[CHECKOUT] Checkout requested CVV — resubmitting for instruction ${instructionId.slice(0, 8)}...`);
        const cvvRes = await this.submitPaymentCvv(page, cartData, cvv, instructionId);

        if (!cvvRes.ok && !/CARD_PAYMENT_EXIST|already present/i.test(cvvRes.text)) {
            const json = parseJsonSafe(cvvRes.text);
            const message = extractCheckoutError(cvvRes.text, json);
            throw new Error(`CVV resubmit HTTP ${cvvRes.status}: ${message}`);
        }

        return this.submitCheckout(page);
    }

    async checkout(tcin) {
        if (!this.session.loggedIn) {
            throw new Error('Auto checkout requires a logged-in Target account');
        }

        const started = Date.now();
        logger.warn(`[CHECKOUT] Starting auto checkout for TCIN ${tcin}`);

        const page = await this.session.getCheckoutPage();
        let cartData = null;
        let prepComplete = false;

        const result = await retryAsync(async (attempt) => {
            if (this.config._shuttingDown) {
                throw new Error('Checkout aborted — bot stopping');
            }
            if (attempt > 1) {
                logger.warn(`Checkout retry ${attempt}/${this.config.checkoutMaxRetries} for TCIN ${tcin}`);
            }

            if (!prepComplete) {
                cartData = await this.prepareCheckout(page);
                cartData = await this.ensureShipFulfillment(page, cartData, tcin);
                prepComplete = true;
            }

            let pre = await this.preCheckout(page);
            if (!pre.ok) {
                const json = parseJsonSafe(pre.text);
                let message = pre.fetchError
                    ? `Network error during pre-checkout: ${pre.text}`
                    : extractCheckoutError(pre.text, json);

                if (this.needsShippingRetry(message)) {
                    cartData = await this.tryApplyShippingFallback(page, cartData);
                    pre = await this.preCheckout(page);
                    if (!pre.ok) {
                        json = parseJsonSafe(pre.text);
                        message = extractCheckoutError(pre.text, json);
                    }
                }

                if (!pre.ok) {
                    logger.warn(`[CHECKOUT] pre_checkout failed: ${pre.text.slice(0, 300)}`);
                    const err = new Error(`Pre-checkout HTTP ${pre.status}: ${message}`);
                    if (isAuthDeniedError(pre.text) || pre.status === 401) {
                        logger.warn(`Pre-checkout auth blocked (attempt ${attempt})`);
                    }
                    throw err;
                }
            }

            const preJson = parseJsonSafe(pre.text);
            if (preJson) {
                cartData = preJson;
            }

            if (this.config.targetCardCvv) {
                cartData = await this.ensurePaymentCvv(page, cartData, this.config.targetCardCvv);
            } else {
                logger.warn('[CHECKOUT] No TARGET_CARD_CVV configured — checkout may require CVV or browser fallback');
            }

            let checkoutRes = await this.submitCheckout(page);
            if (!checkoutRes.ok && needsCvvRetry(extractCheckoutError(checkoutRes.text, parseJsonSafe(checkoutRes.text)), checkoutRes.text)) {
                checkoutRes = await this.retryCheckoutWithCvv(page, cartData, checkoutRes);
            }

            return this.parseCheckoutResponse(checkoutRes);
        }, {
            maxAttempts: this.config.checkoutMaxRetries,
            baseDelayMs: this.config.checkoutRetryDelayMs,
            isRetriable: isRetriableCheckoutError,
            shouldAbort: () => !!this.config._shuttingDown,
            onBeforeRetry: async (error) => {
                if (isAuthDeniedError(error.message)) {
                    logger.warn('[CHECKOUT] Auth blocked — refreshing session and re-prepping checkout');
                    prepComplete = false;
                    cartData = null;
                    if (this.session.authService) {
                        await this.session.authService.ensureFreshTokens(page).catch(() => {});
                    }
                }
            },
        });

        logger.warn(`${formatOrderLogLine(result.order)} in ${Date.now() - started}ms (api)`);
        if (result.order.internalId && result.order.orderNumber) {
            logger.warn(`[CHECKOUT] Confirmation ref: ${result.order.internalId}`);
        }

        return result;
    }
}

module.exports = TargetCheckoutApiService;
