const { CART_PAGE_API_KEY, CART_PAGE_FIELDS, browserFetch, parseJsonSafe } = require('./targetApiClient');

function buildGuestRegistrationBody(config, { loggedIn = false } = {}) {
    const storeId = String(config.storeId || '1375');
    const zip = String(config.zip || '55403');
    const state = String(config.state || 'MN');
    const lat = String(config.latitude ?? 44.986);
    const lon = String(config.longitude ?? -93.261);

    const body = {
        cart_type: 'REGULAR',
        shopping_context: 'DIGITAL',
        channel_id: '90',
        guest_profile: { preferred_store_id: storeId },
        guest_location: {
            country: 'US',
            latitude: lat,
            longitude: lon,
            state,
            zip_code: zip,
        },
        shopping_location_id: storeId,
    };

    // Logged-in members must not send guest_email_id — Target returns 400.
    if (!loggedIn && config.targetEmail) {
        body.guest_email_id = config.targetEmail;
    }

    return body;
}

function cartPageUrl(fields = CART_PAGE_FIELDS) {
    return `https://carts.target.com/web_checkouts/v1/cart?cart_type=REGULAR&field_groups=${fields}&key=${CART_PAGE_API_KEY}`;
}

async function registerGuestSession(page, config, { loggedIn = false } = {}) {
    return browserFetch(page, {
        url: cartPageUrl(CART_PAGE_FIELDS),
        method: 'PUT',
        body: buildGuestRegistrationBody(config, { loggedIn }),
        referer: 'https://www.target.com/cart',
    });
}

function getCartItemChannel(item) {
    return String(
        item?.item_channel_id ||
        item?.cart_item?.item_channel_id ||
        item?.channel_id ||
        ''
    );
}

function cartIsCheckoutReady(cartData) {
    if (!cartData) return false;
    if (cartData.guest_registered === false) return false;
    const items = cartData?.cart_items || cartData?.items || [];
    return items.every(item => getCartItemChannel(item) === '90' || getCartItemChannel(item) === '');
}

module.exports = {
    buildGuestRegistrationBody,
    cartPageUrl,
    registerGuestSession,
    getCartItemChannel,
    cartIsCheckoutReady,
    parseJsonSafe,
};
