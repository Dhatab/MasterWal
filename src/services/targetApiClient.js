const API_KEY = '9f36aeafbe60771e321a7cc95a78140772ab3e96';
const CART_PAGE_API_KEY = 'e59ce3b531b2c39afb2e2b8a71ff10113aac2a14';
const CART_FIELDS = 'CART%2CCART_ITEMS%2CSUMMARY';
const CART_PAGE_FIELDS = 'ADDRESSES%2CCART%2CCART_ITEMS%2CFINANCE_PROVIDERS%2CPROMOTION_CODES%2CSUMMARY';
const CHECKOUT_FIELDS = 'ADDRESSES%2CCART%2CCART_ITEMS%2CDELIVERY_WINDOWS%2CFINANCE_PROVIDERS%2CPAYMENT_INSTRUCTIONS%2CPICKUP_INSTRUCTIONS%2CPROMOTION_CODES%2CSUMMARY';
const CHECKOUT_START_REFERER = 'https://www.target.com/checkout/start';

async function getAccessToken(page) {
    const cookies = await page.cookies('https://www.target.com', 'https://target.com').catch(() => []);
    return cookies.find(c => c.name === 'accessToken')?.value || null;
}

async function getSessionCookieHeader(page) {
    const cookies = await page.cookies(
        'https://www.target.com',
        'https://target.com',
        'https://carts.target.com',
        'https://api.target.com',
        'https://gsp.target.com',
    ).catch(() => []);
    return cookies.map(c => `${c.name}=${c.value}`).join('; ');
}

/** Node-side fetch with session cookies — bypasses browser CORS (api.target.com). */
async function nodeFetchWithSession(page, {
    url,
    method = 'GET',
    body = null,
    referer = 'https://www.target.com/',
    apiKey = null,
    authToken = null,
}) {
    let token = authToken;
    if (token === undefined) {
        token = await getAccessToken(page);
    }

    const headers = {
        Accept: 'application/json',
        'x-application-name': 'web',
        Cookie: await getSessionCookieHeader(page),
    };
    if (body !== null && body !== undefined) {
        headers['Content-Type'] = 'application/json';
    }
    if (referer) {
        headers.Referer = referer;
        headers.Origin = 'https://www.target.com';
    }
    if (apiKey) {
        headers['x-api-key'] = apiKey;
    }
    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    try {
        const res = await fetch(url, {
            method,
            headers,
            body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        return { status: res.status, ok: res.ok, text, fetchError: null };
    } catch (err) {
        return {
            status: 0,
            ok: false,
            text: err?.message || String(err),
            fetchError: 'network',
        };
    }
}

async function browserFetch(page, {
    url,
    method = 'GET',
    body = null,
    referer = 'https://www.target.com/',
    apiKey = null,
    authToken = null,
}) {
    let token = authToken;
    if (token === undefined) {
        token = await getAccessToken(page);
    }

    const result = await page.evaluate(async ({ fetchUrl, fetchMethod, fetchBody, fetchReferer, fetchApiKey, fetchAuthToken }) => {
        try {
            const headers = {
                Accept: 'application/json',
                'x-application-name': 'web',
            };
            if (fetchBody !== null && fetchBody !== undefined) {
                headers['Content-Type'] = 'application/json';
            }
            if (fetchReferer) {
                headers.Referer = fetchReferer;
            }
            if (fetchReferer && fetchReferer.includes('target.com')) {
                headers.Origin = 'https://www.target.com';
            }
            if (fetchApiKey) {
                headers['x-api-key'] = fetchApiKey;
            }
            if (fetchAuthToken) {
                headers.Authorization = `Bearer ${fetchAuthToken}`;
            }
            const res = await fetch(fetchUrl, {
                method: fetchMethod,
                headers,
                body: fetchBody !== null && fetchBody !== undefined ? JSON.stringify(fetchBody) : undefined,
                credentials: 'include',
                referrerPolicy: 'strict-origin-when-cross-origin',
            });
            const text = await res.text();
            return { status: res.status, ok: res.ok, text, fetchError: null };
        } catch (err) {
            return {
                status: 0,
                ok: false,
                text: err?.message || String(err),
                fetchError: 'network',
            };
        }
    }, {
        fetchUrl: url,
        fetchMethod: method,
        fetchBody: body,
        fetchReferer: referer,
        fetchApiKey: apiKey,
        fetchAuthToken: token,
    }).catch(err => ({
        status: 0,
        ok: false,
        text: err?.message || String(err),
        fetchError: 'evaluate',
    }));

    return result;
}

function parseJsonSafe(text) {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function extractOrderInfo(json) {
    const order = json?.orders?.[0] || json?.order;
    if (!order) return null;

    const orderNumber = order.order_number || order.guest_order_number || null;
    const internalId = order.order_id || order.id || null;
    const displayId = orderNumber || internalId;

    return {
        orderId: displayId,
        orderNumber,
        internalId: orderNumber && internalId && orderNumber !== internalId ? internalId : null,
        total: order.summary?.total?.formatted_amount || order.total?.formatted_amount || null,
        items: (order.cart_items || order.items || []).map(item => ({
            tcin: item.tcin,
            title: item?.item_attributes?.description || item?.item?.product_description?.title,
            quantity: item.quantity,
        })),
    };
}

function formatOrderLogLine(order) {
    if (!order?.orderId) return 'ORDER PLACED';
    const parts = [`ORDER PLACED — #${order.orderNumber || order.orderId}`];
    if (order.orderNumber && order.internalId) {
        parts.push(`ref ${order.internalId.slice(0, 8)}...`);
    }
    if (order.total) {
        parts.push(order.total);
    }
    return parts.join(' — ');
}

function extractCheckoutError(text, json) {
    const combined = `${text} ${JSON.stringify(json || {})}`;
    if (/missing cvv|pin code on payment/i.test(combined)) {
        return 'Payment needs CVV — add a saved card on Target.com with CVV stored, or complete checkout manually';
    }
    if (/shipping address|address.*required|no address/i.test(combined)) {
        return 'Shipping address missing — set a default address on your Target account';
    }
    if (/payment.*required|no payment/i.test(combined)) {
        return 'Payment method missing — save a default card on your Target account';
    }
    if (/ERR_AUTH_DENIED|401/i.test(combined)) {
        return 'Checkout blocked by Target auth (401)';
    }
    if (/guest is not registered/i.test(combined)) {
        return 'Guest is not registered — cart not linked to your Target account (checkout prep failed)';
    }
    if (/tracking email can only be updated by anonymous/i.test(combined)) {
        return 'Tracking Email can only be updated by anonymous guests — logged-in checkout should not send guest_email_id';
    }
    return json?.errorMessage || json?.message || json?.Error?.Detail || text.slice(0, 200);
}

function extractPaymentInstructionId(text, json) {
    const combined = `${text} ${JSON.stringify(json || {})}`;
    const patterns = [
        /Missing CVV or PIN code on payment instruction ([a-f0-9-]+)/i,
        /payment instruction[:\s]+([a-f0-9-]+)/i,
        /"payment_instruction_id"\s*:\s*"([a-f0-9-]+)"/i,
    ];
    for (const pattern of patterns) {
        const match = combined.match(pattern);
        if (match?.[1]) return match[1];
    }

    const instructions = json?.payment_instructions || json?.cart?.payment_instructions || [];
    const card = instructions.find(p =>
        p?.payment_type === 'CARD' ||
        p?.card_details ||
        /card/i.test(p?.payment_type || '')
    );
    return card?.payment_instruction_id || card?.instruction_id || card?.id || null;
}

function needsCvvRetry(message, text = '') {
    return /missing cvv|pin code on payment|cvv.*required/i.test(`${message} ${text}`);
}

module.exports = {
    API_KEY,
    CART_PAGE_API_KEY,
    CART_FIELDS,
    CART_PAGE_FIELDS,
    CHECKOUT_FIELDS,
    CHECKOUT_START_REFERER,
    browserFetch,
    nodeFetchWithSession,
    getAccessToken,
    parseJsonSafe,
    extractOrderInfo,
    formatOrderLogLine,
    extractCheckoutError,
    extractPaymentInstructionId,
    needsCvvRetry,
};
