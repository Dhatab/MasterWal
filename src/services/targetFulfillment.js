/** Shared helpers — GangarBot only buys ship-to-home, never pickup. */

const SHIPPING_FULFILLMENT_PAYLOAD = { type: 'SHIP', ship_method: 'STANDARD' };

function readItemFulfillment(cartItem) {
    const f = cartItem?.fulfillment || cartItem?.item?.fulfillment || {};
    return {
        type: String(f.type || f.fulfillment_type || '').toUpperCase(),
        shipMethod: String(f.ship_method || f.shipping_method || f.fulfillment_method || '').toUpperCase(),
    };
}

function isPickupFulfillment(f) {
    return /PICKUP|CURBSIDE|DRIVE_UP|IN_STORE|OPU/i.test(f.type)
        || /PICKUP|CURBSIDE|STORE_PICKUP|DRIVE/i.test(f.shipMethod);
}

function isShippingFulfillment(f) {
    if (isPickupFulfillment(f)) return false;
    return /SHIP|HOME|MAIL|DELIVERY/i.test(f.type)
        || /STANDARD|EXPRESS|RUSH|SHIP|GROUND|2DAY|OVERNIGHT/i.test(f.shipMethod);
}

function cartItemIsShipped(cartItem) {
    return isShippingFulfillment(readItemFulfillment(cartItem));
}

function describeFulfillment(cartItem) {
    const f = readItemFulfillment(cartItem);
    if (!f.type && !f.shipMethod) return 'unknown';
    return f.shipMethod || f.type;
}

module.exports = {
    SHIPPING_FULFILLMENT_PAYLOAD,
    readItemFulfillment,
    isPickupFulfillment,
    isShippingFulfillment,
    cartItemIsShipped,
    describeFulfillment,
};
