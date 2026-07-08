const logger = require('../utils/logger');

class WalmartAuthService {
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

    ensureCredentials() {
        const email = (this.config.walmartEmail || '').trim();
        const password = (this.config.walmartPassword || '').trim();
        if (!email || !password) {
            throw new Error('Walmart email and password are required — add them in Account settings');
        }
        return { email, password };
    }

    async isLoggedInViaCookies() {
        const cookies = await this.page.cookies('https://www.walmart.com').catch(() => []);
        return cookies.some(c => /^(ACID|hasCID|auth|customer)$/i.test(c.name));
    }

    async isLoggedInPassive() {
        const url = this.page.url();
        if (url.includes('/account/login') || url.includes('/signin')) return false;

        if (await this.isLoggedInViaCookies()) return true;

        const pageText = await this.page.evaluate(() => document.body?.innerText || '').catch(() => '');
        if (/sign in|create account|enter your email/i.test(pageText)) return false;
        return /sign out|log out|hi,|hello,|account settings|purchase history|my account|reorder/i.test(pageText);
    }

    async openLoginPage() {
        await this.page.goto('https://www.walmart.com/account/login', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});
        await this.delay(1500);
    }

    async tryAutomatedLogin(email, password) {
        const filled = await this.page.evaluate(({ emailValue, passwordValue }) => {
            const emailInput = document.querySelector(
                'input[type="email"], input[name="email"], input[name="phoneNumber"], #email, #sign-in-email'
            );
            const passwordInput = document.querySelector('input[type="password"], input[name="password"], #password');
            if (!emailInput || !passwordInput) {
                return { ok: false, reason: 'login_fields_not_found' };
            }

            emailInput.focus();
            emailInput.value = emailValue;
            emailInput.dispatchEvent(new Event('input', { bubbles: true }));
            emailInput.dispatchEvent(new Event('change', { bubbles: true }));

            passwordInput.focus();
            passwordInput.value = passwordValue;
            passwordInput.dispatchEvent(new Event('input', { bubbles: true }));
            passwordInput.dispatchEvent(new Event('change', { bubbles: true }));

            const submit = document.querySelector(
                'button[type="submit"], button[data-automation-id="signin-submit-btn"], form button'
            );
            if (submit) {
                submit.click();
                return { ok: true, clicked: true };
            }

            return { ok: true, clicked: false };
        }, { emailValue: email, passwordValue: password }).catch(err => ({ ok: false, reason: err.message }));

        if (!filled.ok) {
            logger.warn(`Walmart auto-login skipped — ${filled.reason || 'could not fill form'}`);
            return false;
        }

        await this.delay(2500);
        return this.isLoggedInPassive();
    }

    async waitForManualLogin(timeoutMs = 300000) {
        logger.warn('>>> Log into Walmart in the Chrome window (required for queue drops) <<<');
        logger.warn(`Using account ${this.maskEmail(this.config.walmartEmail)}`);

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            await this.delay(2000);
            try {
                if (await this.isLoggedInPassive()) {
                    logger.warn(`Walmart login saved — ${this.maskEmail(this.config.walmartEmail)}`);
                    return true;
                }
            } catch (error) {
                if (error.message.includes('closed')) {
                    throw new Error('Browser was closed during login');
                }
            }
        }

        throw new Error('Walmart login timed out — sign in via Chrome, then click Start Bot again');
    }

    async loginRequired() {
        const { email, password } = this.ensureCredentials();

        await this.page.goto('https://www.walmart.com', {
            waitUntil: 'domcontentloaded',
            timeout: this.config.timeout,
        }).catch(() => {});

        if (await this.isLoggedInPassive()) {
            logger.info(`Walmart session: logged in — ${this.maskEmail(email)}`);
            return true;
        }

        await this.openLoginPage();

        const autoLoggedIn = await this.tryAutomatedLogin(email, password);
        if (autoLoggedIn) {
            logger.warn(`Walmart login successful — ${this.maskEmail(email)}`);
            return true;
        }

        return this.waitForManualLogin();
    }
}

module.exports = WalmartAuthService;
