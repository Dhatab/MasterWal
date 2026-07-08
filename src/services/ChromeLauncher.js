const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { delay } = require('../utils/retry');

const USER_CHROME_PROFILE = path.join(__dirname, '../../data/user-chrome');

const DEFAULT_CHROME_PATHS = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);

class ChromeLauncher {
    constructor() {
        this.chromeProcess = null;
        this.launchedByBot = false;
    }

    getProfileDir() {
        return USER_CHROME_PROFILE;
    }

    findChromeExecutable() {
        for (const candidate of DEFAULT_CHROME_PATHS) {
            if (candidate && fs.existsSync(candidate)) return candidate;
        }
        return null;
    }

    buildDebugUrl(port) {
        return `http://127.0.0.1:${port}`;
    }

    async isDebugReady(debugUrl) {
        try {
            const res = await fetch(`${debugUrl.replace(/\/$/, '')}/json/version`, {
                signal: AbortSignal.timeout(2500),
            });
            return res.ok;
        } catch {
            return false;
        }
    }

    async waitForDebugReady(debugUrl, timeoutMs = 30000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (await this.isDebugReady(debugUrl)) return true;
            await delay(400);
        }
        return false;
    }

    async launchChrome(port, config, startUrl = 'about:blank') {
        const chromePath = this.findChromeExecutable();
        if (!chromePath) {
            throw new Error('Google Chrome not found. Install Chrome or set CHROME_PATH in .env');
        }

        fs.mkdirSync(USER_CHROME_PROFILE, { recursive: true });

        const args = [
            `--remote-debugging-port=${port}`,
            `--user-data-dir=${USER_CHROME_PROFILE}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-blink-features=AutomationControlled',
        ];

        if (config?.chromeStartMinimized !== false) {
            args.push('--start-minimized');
        }

        args.push(startUrl);

        const spawnOpts = {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
        };

        this.chromeProcess = spawn(chromePath, args, spawnOpts);
        this.chromeProcess.unref();
        this.launchedByBot = true;
    }

    async ensureReady(config) {
        const port = config.chromeDebugPort || 9222;
        const debugUrl = (config.chromeDebugUrl || this.buildDebugUrl(port)).replace(/\/$/, '');

        if (await this.isDebugReady(debugUrl)) {
            return { debugUrl, launched: false };
        }

        if (config.autoLaunchChrome === false) {
            throw new Error(
                'Chrome is not running. Set AUTO_LAUNCH_CHROME=true in .env or start the bot from the dashboard.'
            );
        }

        await this.launchChrome(port, config, 'https://www.walmart.com');
        const ready = await this.waitForDebugReady(debugUrl);
        if (!ready) {
            throw new Error('Chrome launched but debug port did not become ready in time');
        }

        return { debugUrl, launched: true };
    }

    async getStatus(config) {
        const port = config.chromeDebugPort || 9222;
        const debugUrl = (config.chromeDebugUrl || this.buildDebugUrl(port)).replace(/\/$/, '');
        const connected = await this.isDebugReady(debugUrl);
        let browser = null;
        if (connected) {
            try {
                const res = await fetch(`${debugUrl}/json/version`, { signal: AbortSignal.timeout(2500) });
                const data = await res.json();
                browser = data.Browser || 'Chrome';
            } catch {
                // ignore
            }
        }
        return { connected, url: debugUrl, browser, profile: USER_CHROME_PROFILE };
    }
}

module.exports = new ChromeLauncher();
