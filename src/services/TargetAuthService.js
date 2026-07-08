const logger = require('../utils/logger');



class TargetAuthService {

    constructor(session, config) {

        this.session = session;

        this.config = config;

    }



    get page() {

        return this.session.page;

    }



    maskEmail(email) {

        if (!email || !email.includes('@')) return 'unknown';

        const [local, domain] = email.split('@');

        const masked = local.length <= 2 ? `${local[0]}***` : `${local.slice(0, 2)}***`;

        return `${masked}@${domain}`;

    }



    async delay(ms) {

        return new Promise(r => setTimeout(r, ms));

    }



    async isLoggedInViaCookies() {

        const cookies = await this.page.cookies('https://www.target.com').catch(() => []);

        return cookies.some(c => /^(accessToken|refreshToken|idToken|login-session|egcSession)$/i.test(c.name));

    }



    async isLoggedInPassive() {

        const url = this.page.url();

        if (url.includes('/login')) return false;



        if (await this.isLoggedInViaCookies()) return true;



        const pageText = await this.page.evaluate(() => document.body?.innerText || '').catch(() => '');

        if (/sign in|create account|enter your email|continue as guest/i.test(pageText)) return false;

        return /sign out|log out|order history|hi,|hello,|account settings|manage account|purchase history/i.test(pageText);

    }



    async openAccountOrLogin() {

        const pages = await this.session.browser.pages();

        const targetPage = pages.find(p => {

            const u = p.url();

            return u.includes('target.com') && !u.startsWith('chrome://');

        });

        if (targetPage) {

            this.session.page = targetPage;

        }

        if (await this.isLoggedInViaCookies()) return;



        await this.page.goto('https://www.target.com/account', {

            waitUntil: 'domcontentloaded',

            timeout: this.config.timeout,

        });

        await this.delay(1500);

    }



    async waitForManualLogin(timeoutMs = 300000) {

        logger.warn('>>> First-time setup: log into Target in the Chrome window (one time only) <<<');

        logger.warn('Your login is saved — you will not need to do this again');



        const deadline = Date.now() + timeoutMs;



        while (Date.now() < deadline) {

            await this.delay(2000);



            try {

                const url = this.page.url();

                if (url.includes('/login')) continue;



                if (await this.isLoggedInPassive()) {

                    logger.warn(`Target login saved — ${this.maskEmail(this.config.targetEmail || 'account')}`);

                    return true;

                }



                if (!url.includes('/account')) {

                    await this.page.goto('https://www.target.com/account', {

                        waitUntil: 'domcontentloaded',

                        timeout: this.config.timeout,

                    }).catch(() => {});

                    await this.delay(1500);

                    if (await this.isLoggedInPassive()) {

                        logger.warn(`Target login saved — ${this.maskEmail(this.config.targetEmail || 'account')}`);

                        return true;

                    }

                }

            } catch (error) {

                if (error.message.includes('closed')) {

                    throw new Error('Browser was closed during login');

                }

            }

        }



        throw new Error('Login timed out — sign into Target in the Chrome window, then click Start Bot again');

    }



    async refreshAccessToken(page = this.page) {
        const response = await page.evaluate(async () => {
            const res = await fetch('https://gsp.target.com/gsp/oauth_tokens/v2/client_tokens', {
                method: 'POST',
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    'x-application-name': 'web',
                },
                body: JSON.stringify({
                    grant_type: 'refresh_token',
                    client_credential: { client_id: 'ecom-web-1.0.0' },
                }),
                credentials: 'include',
            });
            const text = await res.text();
            return { status: res.status, ok: res.ok, text };
        }).catch(error => ({ status: 0, ok: false, text: error.message }));

        if (!response.ok) {
            logger.warn('Token refresh failed — checkout may require re-login in Chrome', {
                status: response.status,
                detail: response.text.slice(0, 120),
            });
            return false;
        }

        logger.warn('Target session tokens refreshed');
        return true;
    }

    async ensureFreshTokens(page = this.page) {
        if (!await this.isLoggedInViaCookies()) return false;
        return this.refreshAccessToken(page);
    }

    async loginOrGuest() {

        await this.openAccountOrLogin();



        if (await this.isLoggedInPassive()) {

            logger.warn(`Already logged in — ${this.maskEmail(this.config.targetEmail || 'account')}`);

            return true;

        }



        if (!this.page.url().includes('/login')) {

            await this.page.goto('https://www.target.com/login', {

                waitUntil: 'domcontentloaded',

                timeout: this.config.timeout,

            }).catch(() => {});

            await this.delay(1500);

        }



        try {

            return await this.waitForManualLogin();

        } catch (error) {

            logger.warn('Not logged in — continuing as guest', { error: error.message });

            return false;

        }

    }

}



module.exports = TargetAuthService;


