const WALMART_SELLER_PATTERN = /^walmart(\.com)?$/i;

// Soft-block / waiting-room copy that only appears as VISIBLE page text during a drop.
// Kept deliberately specific: generic phrases (e.g. "join the queue", "high demand")
// also live inside Walmart's bundled JS and would false-positive on every page.
//
// IMPORTANT: "getting ready" and "you're in line" are DIFFERENT states.
// Getting-ready → refresh product page until join UI /qp appears.
// Already in line → STOP. Refreshing kicks the user out of line.
const GETTING_READY_PATTERNS = [
    /getting this item ready\s+for\s+you/i,
    /sorry[\s,]*we'?re getting this item ready/i,
    /we'?re getting (this|your) item ready/i,
];

const ALREADY_IN_LINE_PATTERNS = [
    /you'?re in line/i,
    /you are in line/i,
];

// Combined for monitoring drop detection (either means the drop is live).
const DROP_LIVE_TEXT_PATTERNS = [
    ...GETTING_READY_PATTERNS,
    ...ALREADY_IN_LINE_PATTERNS,
];

function buildProductUrl(itemId) {
    const id = String(itemId).trim();
    return `https://www.walmart.com/ip/${id}`;
}

// Strip <script>/<style> so bundled JS string literals can't trip the text match.
function stripCode(html) {
    return String(html || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ');
}

function detectGettingReadySignal(htmlOrText) {
    const h = stripCode(htmlOrText);
    if (!h) return false;
    return GETTING_READY_PATTERNS.some((re) => re.test(h));
}

function detectAlreadyInLineSignal(htmlOrText) {
    const h = stripCode(htmlOrText);
    if (!h) return false;
    return ALREADY_IN_LINE_PATTERNS.some((re) => re.test(h));
}

function parsePrice(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    const parsed = parseFloat(String(value).replace(/[^0-9.]/g, ''));
    return Number.isFinite(parsed) ? parsed : null;
}

function parseAvailabilityStatus(status) {
    const normalized = String(status || '').toUpperCase();
    if (normalized === 'IN_STOCK' || normalized === 'LIMITED_STOCK') {
        return { inStock: true, reason: normalized };
    }
    if (normalized === 'OUT_OF_STOCK') {
        return { inStock: false, reason: 'OUT_OF_STOCK' };
    }
    return { inStock: false, reason: normalized || 'unknown' };
}

function pickOfferSeller(offer) {
    if (!offer) return null;
    return {
        sellerName: offer.sellerName || offer.sellerDisplayName || offer.seller?.name || '',
        catalogSellerId: offer.catalogSellerId ?? offer.seller?.catalogSellerId,
        sellerId: offer.sellerId || offer.seller?.sellerId,
        soldByWalmart: offer.soldByWalmart ?? offer.seller?.soldByWalmart,
        price: parsePrice(offer.priceInfo?.currentPrice?.price ?? offer.price ?? offer.currentPrice?.price),
    };
}

function isWalmartSeller(product) {
    if (!product) return false;

    const catalogSellerId = product.catalogSellerId ?? product.seller?.catalogSellerId;
    if (catalogSellerId === 0 || catalogSellerId === '0') return true;

    const sellerName = product.sellerName || product.sellerDisplayName || product.seller?.name || '';
    if (WALMART_SELLER_PATTERN.test(String(sellerName).trim())) return true;

    if (product.soldByWalmart === true || product.walmartSeller === true) return true;

    for (const offer of [product.primaryOffer, product.winnerOffer, product.offer, product.buyBoxOffer]) {
        const picked = pickOfferSeller(offer);
        if (!picked) continue;
        if (picked.catalogSellerId === 0 || picked.catalogSellerId === '0') return true;
        if (WALMART_SELLER_PATTERN.test(String(picked.sellerName).trim())) return true;
        if (picked.soldByWalmart === true) return true;
    }

    return false;
}

function extractProductFromNextData(html) {
    const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!match) return null;

    try {
        const data = JSON.parse(match[1]);
        const product = data?.props?.pageProps?.initialData?.data?.product;
        if (!product) return null;

        const offer = pickOfferSeller(product.primaryOffer || product.winnerOffer || product.offer || product.buyBoxOffer);
        const sellerName = product.sellerName
            || product.sellerDisplayName
            || product.seller?.name
            || offer?.sellerName
            || '';

        return {
            id: product.id,
            name: product.name,
            availabilityStatus: product.availabilityStatus,
            price: parsePrice(product.priceInfo?.currentPrice?.price ?? offer?.price),
            sellerName,
            catalogSellerId: product.catalogSellerId ?? product.seller?.catalogSellerId ?? offer?.catalogSellerId,
            sellerId: product.sellerId || product.seller?.sellerId || offer?.sellerId,
            soldByWalmart: isWalmartSeller(product),
        };
    } catch {
        return null;
    }
}

function evaluateOffer(product, maxPrice) {
    const stock = parseAvailabilityStatus(product.availabilityStatus);
    const price = parsePrice(product.price);
    const walmartSeller = product.soldByWalmart ?? isWalmartSeller(product);
    const sellerName = product.sellerName || 'unknown';

    const base = {
        availabilityStatus: product.availabilityStatus,
        price,
        sellerName,
        walmartSeller,
        name: product.name,
        maxPrice: maxPrice ?? null,
    };

    if (!stock.inStock) {
        return { eligible: false, inStock: false, reason: stock.reason, ...base };
    }

    if (!walmartSeller) {
        return { eligible: false, inStock: true, reason: 'third_party_seller', ...base };
    }

    // Walmart selling + in stock = drop is live. Open + queue regardless of price.
    // Max price is informational only — missing the queue is worse than an over-cap price
    // (you can still decline to buy). Never block the open on price.
    if (maxPrice != null && price != null && price > maxPrice) {
        return { eligible: true, inStock: true, reason: 'walmart_in_stock_over_max', ...base };
    }

    if (maxPrice != null && price == null) {
        // Price missing from __NEXT_DATA__ during a drop — still open.
        return { eligible: true, inStock: true, reason: 'price_unknown', ...base };
    }

    return { eligible: true, inStock: true, reason: 'walmart_in_stock', ...base };
}

module.exports = {
    buildProductUrl,
    parsePrice,
    parseAvailabilityStatus,
    extractProductFromNextData,
    isWalmartSeller,
    evaluateOffer,
    detectGettingReadySignal,
    detectAlreadyInLineSignal,
    DROP_LIVE_TEXT_PATTERNS,
    GETTING_READY_PATTERNS,
    ALREADY_IN_LINE_PATTERNS,
};
