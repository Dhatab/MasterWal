const puppeteer = require('puppeteer');
const chromeLauncher = require('./ChromeLauncher');
const WalmartAuthService = require('./WalmartAuthService');
const logger = require('../utils/logger');

// Bring a Chrome window to the front (un-minimize) so the user can sign in.
async function restoreWindow(browser, page) {
    try {
        if (page?.bringToFront) await page.bringToFront();
        const target = page?.target?.() || browser?.target?.();
        if (!target) return;
        const client = await target.createCDPSession();
        const { windowId } = await client.send('Browser.getWindowForTarget', {
            targetId: target._targetId,
        });
        await client.send('Browser.setWindowBounds', {
            windowId,
            bounds: { windowState: 'normal', left: 80, top: 40, width: 1280, height: 900 },
        });
    } catch (err) {
        logger.warn(`Account verify — restore window skipped: ${err.message}`);
    }
}

// Reuse a plain walmart.com tab if one is open (avoids piling up tabs on repeat
// clicks); never hijack an open /qp queue tab or a product page.
function pickReusablePage(pages) {
    return pages.find((p) => {
        const u = p.url() || '';
        return u.includes('walmart.com')
            && !u.startsWith('chrome://')
            && !/\/qp(\?|$|\/)/i.test(u)
            && !/qpdata=/i.test(u)
            && !/\/ip\//i.test(u);
    }) || null;
}

/**
 * Open walmart.com in a visible Chrome window (using the saved bot profile) and
 * report whether the account is signed in. If not, the user can sign in right
 * there — the session persists in the profile for the next bot run.
 *
 * Works whether or not the bot is running (connects to the same debug endpoint).
 */
async function verifyAccount(config) {
    const { debugUrl } = await chromeLauncher.ensureReady(config);
    const browser = await puppeteer.connect({ browserURL: debugUrl, defaultViewport: null });

    try {
        const pages = await browser.pages();
        const page = pickReusablePage(pages) || await browser.newPage();

        await page.goto('https://www.walmart.com', {
            waitUntil: 'domcontentloaded',
            timeout: config.timeout,
        }).catch(() => {});

        await restoreWindow(browser, page);

        const auth = new WalmartAuthService({ page }, config);
        const loggedIn = await auth.isLoggedInPassive().catch(() => false);

        logger.info(`Account verify — ${loggedIn ? 'signed in' : 'not signed in'}`);
        return { loggedIn, email: config.walmartEmail || '' };
    } finally {
        // Leave the tab open so the user can sign in; just drop our connection.
        await browser.disconnect().catch(() => {});
    }
}

module.exports = { verifyAccount };
