function delay(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function isAuthDeniedError(message = '') {
    return /401|_ERR_AUTH_DENIED|ERR_AUTH_DENIED|T83072242/i.test(message);
}

function isQuantityLimitError(message = '') {
    return /quantity|qty|limit|maximum|exceed|ITEM_QUANTITY|CART_ITEM_QUANTITY|too many/i.test(message);
}

function isRetriableCartError(message = '') {
    return isAuthDeniedError(message) ||
        isQuantityLimitError(message) ||
        /429|503|502|504|520|524|timeout|ECONNRESET|ETIMEDOUT|ENOTFOUND|failed to fetch|network error|not found in cart|checkout blocked|pre-checkout blocked|service unavailable|temporarily unavailable|try again/i.test(message);
}

function isRetriableCheckoutError(message = '') {
    return isRetriableCartError(message) ||
        /guest is not registered|missing cvv|pin code on payment|pre-checkout|checkout http 5/i.test(message);
}

async function retryAsync(fn, {
    maxAttempts = 4,
    baseDelayMs = 400,
    label = 'operation',
    isRetriable = isRetriableCartError,
    onBeforeRetry = null,
    shouldAbort = null,
} = {}) {
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (shouldAbort?.()) {
            throw new Error(`${label} aborted`);
        }
        try {
            return await fn(attempt);
        } catch (error) {
            lastError = error;
            if (attempt >= maxAttempts || !isRetriable(error.message)) {
                throw error;
            }
            if (onBeforeRetry) {
                await onBeforeRetry(error, attempt);
            }
            if (shouldAbort?.()) {
                throw new Error(`${label} aborted`);
            }
            const waitMs = baseDelayMs * attempt;
            await delay(waitMs);
        }
    }
    throw lastError;
}

module.exports = {
    delay,
    isAuthDeniedError,
    isQuantityLimitError,
    isRetriableCartError,
    isRetriableCheckoutError,
    retryAsync,
};
