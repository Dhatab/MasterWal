/**
 * Live preflight: verify monitor proxies against Walmart, then exercise
 * queue confirmation against a local fake /qp waiting room (no real drop needed).
 *
 * Usage: node scripts/live-preflight.js [--queue-only|--proxies-only]
 */
const http = require('http');
const puppeteer = require('puppeteer');
const loadConfig = require('../src/config/loadConfig');
const WatcherPool = require('../src/services/WatcherPool');
const WalmartApiService = require('../src/services/WalmartApiService');
const WalmartQueueService = require('../src/services/WalmartQueueService');
const chromeLauncher = require('../src/services/ChromeLauncher');

const HOLD_ON_HTML = `<!doctype html><html><body><h1>Hold on a moment</h1><p>We'll get you in the waiting room shortly.</p></body></html>`;
const IN_LINE_HTML = `<!doctype html><html><body><h1>You're in line</h1><p>Your position in line is 47. Estimated wait 12 minutes.</p></body></html>`;
const BLANK_HTML = `<!doctype html><html><body></body></html>`;
const PX_HTML = `<!doctype html><html><body><h1>Press and Hold</h1><p>Robot or human?</p><div id="px-captcha" style="width:200px;height:80px;background:#ccc">Press & Hold</div></body></html>`;
const FALSE_LOCK_HTML = `<!doctype html><html><head><script>const copy = "you're in line"; const wait = "estimated wait";</script></head><body><h1>Hold on a moment</h1><p>Hang on, we'll get you in a moment.</p></body></html>`;
// Wording the bot has never been taught. The Aug 13 drop died here: the old
// classifier called this "unknown UI" and abandoned the tab after 2 rounds.
const UNKNOWN_HTML = `<!doctype html><html><body><h1>Just a second</h1><p>Thanks for your patience while we sort out the next step for this order.</p></body></html>`;
// Real waiting-room copy that never says the literal phrase "you're in line".
const SEATED_NO_PHRASE_HTML = `<!doctype html><html><body><h1>Almost your turn</h1><p>Estimated wait: 6 minutes. Keep this page open.</p></body></html>`;

function fail(msg) {
    console.error(`FAIL  ${msg}`);
    return false;
}

function pass(msg) {
    console.log(`PASS  ${msg}`);
    return true;
}

async function withTimeout(promise, ms, label) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function startFakeQueueServer() {
    const hits = Object.create(null);
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const kind = url.searchParams.get('kind') || 'blank';
        hits[kind] = (hits[kind] || 0) + 1;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        if (kind === 'hold-then-inline') {
            res.end(hits[kind] <= 2 ? HOLD_ON_HTML : IN_LINE_HTML);
            return;
        }
        // The Aug 13 shape: unrecognised copy that only seats you after the
        // number of refreshes a person had to do by hand.
        if (kind === 'unknown-then-inline') {
            res.end(hits[kind] <= 4 ? UNKNOWN_HTML : IN_LINE_HTML);
            return;
        }
        if (kind === 'blank-then-inline') {
            res.end(hits[kind] <= 2 ? BLANK_HTML : IN_LINE_HTML);
            return;
        }
        if (kind === 'inline') return void res.end(IN_LINE_HTML);
        if (kind === 'seated-no-phrase') return void res.end(SEATED_NO_PHRASE_HTML);
        if (kind === 'hold') return void res.end(HOLD_ON_HTML);
        if (kind === 'px') return void res.end(PX_HTML);
        if (kind === 'false-lock') return void res.end(FALSE_LOCK_HTML);
        res.end(BLANK_HTML);
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, port, hits });
        });
    });
}

function mockSession() {
    return {
        ensureBrowserAlive: async () => {},
        ensurePageOnWalmart: async () => {},
        restoreBrowserWindow: async () => {},
        acquireQueuePage: async () => {
            throw new Error('acquireQueuePage should not run in fake-queue tests');
        },
    };
}

async function testFakeQueue(config) {
    console.log('\n=== Fake waiting-room confirmation ===');
    const { server, port, hits } = await startFakeQueueServer();
    const browser = await puppeteer.launch({
        executablePath: chromeLauncher.findChromeExecutable() || undefined,
        headless: true,
        args: ['--no-first-run', '--disable-blink-features=AutomationControlled'],
    });
    const queueConfig = {
        ...config,
        discordWebhook: '',
        queueInlineConfirmMs: 14000,
        // Compressed cadence so a 14s window still exercises several refreshes.
        queueReloadMs: 600,
        queueReloadMaxMs: 1200,
        queueTicketRetryMs: 400,
        queueRedirectSettleMs: 600,
        timeout: 15000,
    };
    const queue = new WalmartQueueService(mockSession(), queueConfig);
    const page = await browser.newPage();
    let ok = true;

    const runCase = async (kind, itemId, assertFn) => {
        const url = `http://127.0.0.1:${port}/qp?kind=${kind}`;
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
        const result = await queue.confirmInLine(page, itemId);
        const fine = assertFn(result, hits);
        if (!fine) ok = false;
        queue.resetItem(itemId);
        return result;
    };

    try {
        const inline = await runCase('inline', 'FAKE-INLINE', (r) => {
            if (!r.inLine) return fail(`inline: expected inLine, got ${JSON.stringify(r)}`);
            if (r.challenge) return fail('inline: should not be challenge');
            return pass(`inline confirmed inLine (reloads=${r.reloads})`);
        });

        const holdFlip = await runCase('hold-then-inline', 'FAKE-HOLD', (r) => {
            if (!r.inLine) return fail(`hold-then-inline: expected inLine after reloads, got ${JSON.stringify(r)}`);
            if (r.reloads < 1) return fail('hold-then-inline: expected at least one reload');
            return pass(`hold-on flipped to inLine after ${r.reloads} reload(s)`);
        });

        const blank = await runCase('blank', 'FAKE-BLANK', (r) => {
            if (r.inLine) return fail(`blank: false in-line lock ${JSON.stringify(r)}`);
            if (r.challenge) return fail('blank: should not be challenge');
            return pass(`blank did not lock in-line (phase=${r.phase})`);
        });

        const px = await runCase('px', 'FAKE-PX', (r) => {
            if (r.inLine) return fail('px: should not lock in-line');
            if (!r.challenge) return fail(`px: expected challenge, got ${JSON.stringify(r)}`);
            return pass('Press & Hold stopped without in-line lock');
        });

        const falseLock = await runCase('false-lock', 'FAKE-JS', (r) => {
            if (r.inLine) return fail(`false-lock: JS string "you're in line" locked in-line ${JSON.stringify(r)}`);
            return pass(`script-only in-line copy did not lock (phase=${r.phase})`);
        });

        // The regression that cost the Aug 13 drop.
        const unknownFlip = await runCase('unknown-then-inline', 'FAKE-UNKNOWN', (r) => {
            if (!r.inLine) return fail(`unknown-then-inline: gave up on unrecognised copy ${JSON.stringify(r)}`);
            if (r.reloads < 3) return fail(`unknown-then-inline: expected to keep refreshing, only did ${r.reloads}`);
            return pass(`unrecognised copy kept being worked and seated after ${r.reloads} refresh(es)`);
        });

        const blankFlip = await runCase('blank-then-inline', 'FAKE-BLANKFLIP', (r) => {
            if (!r.inLine) return fail(`blank-then-inline: expected inLine after reloads, got ${JSON.stringify(r)}`);
            return pass(`blank page recovered to inLine after ${r.reloads} refresh(es)`);
        });

        const seatedNoPhrase = await runCase('seated-no-phrase', 'FAKE-SEATED', (r) => {
            if (!r.inLine) return fail(`seated-no-phrase: real seat not recognised ${JSON.stringify(r)}`);
            if (r.reloads > 0) return fail(`seated-no-phrase: refreshed a seated room ${r.reloads} time(s)`);
            return pass('seat without the literal "in line" phrase locked without a refresh');
        });

        void inline;
        void holdFlip;
        void blank;
        void px;
        void falseLock;
        void unknownFlip;
        void blankFlip;
        void seatedNoPhrase;
    } finally {
        await browser.close().catch(() => {});
        await new Promise((resolve) => server.close(resolve));
    }
    return ok;
}

async function testWatcherProxies(config) {
    console.log('\n=== Live watcher proxies vs Walmart ===');
    if (!(config.monitorProxies || []).length) {
        return fail('No MONITOR_PROXIES in config');
    }
    console.log(`Configured ${config.monitorProxies.length} monitor prox(ies)`);

    const pool = new WatcherPool(config);
    const started = await withTimeout(pool.init(), 120000, 'WatcherPool.init');
    if (!started || !pool.isActive()) {
        await pool.shutdown().catch(() => {});
        return fail('Watcher pool failed to start — check proxy user/pass/host');
    }
    pass(`Watcher pool up — ${pool.watchers.length} Chrome context(s)`);

    const api = new WalmartApiService({ ensureBrowserAlive: async () => {} }, config);
    api.watcherPool = pool;

    // One enabled SKU from the user's list (Destined Rivals ETB).
    const sampleIds = (config.itemIds || []).slice(0, 3);
    if (!sampleIds.length) sampleIds.push('19965460207');

    let ok = true;
    try {
        const results = await withTimeout(
            api.checkStockBatchViaWatchers(sampleIds),
            90000,
            'checkStockBatchViaWatchers',
        );
        for (const r of results) {
            const line = `${r.itemId} → eligible=${!!r.eligible} reason=${r.reason}${r.price != null ? ` price=${r.price}` : ''}${r.softBlock ? ' SOFT_BLOCK' : ''}`;
            if (r.reason === 'error') {
                ok = fail(line);
            } else {
                pass(line);
            }
        }
        const status = pool.getStatus();
        for (const s of status) {
            console.log(`  proxy ${s.label} state=${s.state} checked=${s.lastPassChecked} blocked=${s.lastPassBlocked}`);
        }
        const allBlocked = results.every((r) => r.reason === 'soft_blocked');
        if (allBlocked) {
            console.warn('WARN  Every sample SKU came back soft-blocked. Proxies reached Walmart but PX is throttling — still usable, may need a few minutes to warm.');
        }
    } catch (err) {
        ok = fail(`Monitor pass: ${err.message}`);
    } finally {
        await pool.shutdown().catch(() => {});
    }
    return ok;
}

async function main() {
    const config = loadConfig();
    const queueOnly = process.argv.includes('--queue-only');
    const proxiesOnly = process.argv.includes('--proxies-only');
    console.log('MasterWal live preflight');
    console.log(`Account: ${config.walmartEmail || '(missing)'}`);
    console.log(`Watchlist: ${(config.itemIds || []).length} SKU(s)`);

    const proxyOk = queueOnly ? null : await testWatcherProxies(config);
    const queueOk = proxiesOnly ? null : await testFakeQueue(config);

    console.log('\n=== Summary ===');
    if (proxyOk !== null) console.log(`Proxies / live Walmart monitor: ${proxyOk ? 'PASS' : 'FAIL'}`);
    if (queueOk !== null) console.log(`Fake waiting-room confirm:      ${queueOk ? 'PASS' : 'FAIL'}`);
    if (proxyOk === false || queueOk === false) process.exit(1);
    console.log('Preflight OK — start the dashboard bot when you are ready for the drop.');
}

main().catch((err) => {
    console.error('Preflight crashed:', err);
    process.exit(1);
});
