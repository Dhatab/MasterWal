const REDSKY_KEY = 'ff457966e64d5e877fdbad070f276d18ecec4a01';

function buildFulfillmentUrl(tcins, config) {
    const params = new URLSearchParams({
        key: REDSKY_KEY,
        tcins: Array.isArray(tcins) ? tcins.join(',') : String(tcins),
        store_id: config.storeId,
        pricing_store_id: config.storeId,
        zip: config.zip,
        state: config.state,
    });
    return `https://redsky.target.com/redsky_aggregations/v1/web/product_summary_with_fulfillment_v1?${params}`;
}

function normalizeRedskyPayload(json, tcin) {
    const summaries = json?.data?.product_summaries;
    if (summaries?.length) {
        const summary = summaries.find(s => String(s.tcin) === String(tcin)) || summaries[0];
        if (summary?.fulfillment) {
            return { data: { product: { fulfillment: summary.fulfillment, tcin: summary.tcin } } };
        }
    }

    const product = json?.data?.product;
    if (product?.fulfillment) {
        return { data: { product } };
    }

    return null;
}

module.exports = { REDSKY_KEY, buildFulfillmentUrl, normalizeRedskyPayload };
