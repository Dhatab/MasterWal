const express = require('express');
const path = require('path');
const botManager = require('../bot/BotManager');
const chromeLauncher = require('../services/ChromeLauncher');
const { verifyAccount } = require('../services/accountVerify');
const loadConfig = require('../config/loadConfig');
const { getSettingsForDashboard, saveSettings, getProfileForDashboard, saveProfile } = require('../config/envStore');
const { getScheduleStatus } = require('../utils/schedule');
const logBus = require('../utils/logBus');
const logger = require('../utils/logger');

const PORT = parseInt(process.env.DASHBOARD_PORT, 10) || 3848;
const logBuffer = [];
const MAX_LOG_BUFFER = 8000;

logBus.on('log', (entry) => {
    logBuffer.push(entry);
    if (logBuffer.length > MAX_LOG_BUFFER) logBuffer.shift();
});

function createDashboardServer() {
    const app = express();
    app.use(express.json());
    app.use(express.static(path.join(__dirname, 'public'), {
        setHeaders(res, filePath) {
            if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
                res.setHeader('Cache-Control', 'no-store');
            }
        },
    }));

    app.get('/api/status', async (req, res) => {
        const settings = getSettingsForDashboard();
        const config = loadConfig();
        const chrome = await chromeLauncher.getStatus(config);
        const bot = botManager.getStatus();
        res.json({
            bot,
            chrome,
            settings,
            profile: getProfileForDashboard(),
            schedule: getScheduleStatus(config, { paused: bot.schedulePaused }),
        });
    });

    app.get('/api/settings', (req, res) => {
        res.json(getSettingsForDashboard());
    });

    app.post('/api/settings', (req, res) => {
        try {
            saveSettings(req.body);
            const reload = botManager.reloadSettings();
            res.json({ ok: true, settings: getSettingsForDashboard(), reload });
        } catch (error) {
            res.status(400).json({ ok: false, error: error.message });
        }
    });

    app.get('/api/profile', (req, res) => {
        res.json(getProfileForDashboard());
    });

    app.post('/api/profile', (req, res) => {
        try {
            saveProfile(req.body);
            const reload = botManager.reloadSettings();
            res.json({ ok: true, profile: getProfileForDashboard(), reload });
        } catch (error) {
            res.status(400).json({ ok: false, error: error.message });
        }
    });

    app.post('/api/bot/start', async (req, res) => {
        try {
            await botManager.start();
            res.json({ ok: true, status: botManager.getStatus() });
        } catch (error) {
            res.status(400).json({ ok: false, error: error.message, status: botManager.getStatus() });
        }
    });

    app.post('/api/bot/stop', async (req, res) => {
        try {
            await botManager.stop();
            res.json({ ok: true, status: botManager.getStatus() });
        } catch (error) {
            res.status(500).json({ ok: false, error: error.message });
        }
    });

    app.get('/api/logs', (req, res) => {
        res.json(logBuffer);
    });

    app.post('/api/logs/clear', (req, res) => {
        logBuffer.length = 0;
        res.json({ ok: true });
    });

    app.get('/api/logs/stream', (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        for (const entry of logBuffer) {
            res.write(`data: ${JSON.stringify(entry)}\n\n`);
        }

        const onLog = (entry) => {
            res.write(`data: ${JSON.stringify(entry)}\n\n`);
        };
        logBus.on('log', onLog);

        req.on('close', () => {
            logBus.off('log', onLog);
        });
    });

    app.get('/api/chrome/check', async (req, res) => {
        res.json(await chromeLauncher.getStatus(loadConfig()));
    });

    // Open walmart.com in a visible Chrome window and report sign-in status.
    // If not signed in, the user can sign in there — it saves to the profile.
    app.post('/api/account/verify', async (req, res) => {
        try {
            const result = await verifyAccount(loadConfig());
            res.json({ ok: true, ...result });
        } catch (error) {
            res.status(400).json({ ok: false, error: error.message });
        }
    });

    return app;
}

function openDashboardInBrowser() {
    if (process.env.OPEN_DASHBOARD === 'false') return;
    const url = `http://localhost:${PORT}`;
    try {
        const { exec } = require('child_process');
        // windowsHide keeps this from flashing a throwaway console window — that's
        // the cmd popup we used to get from the .bat's browser-open helper.
        if (process.platform === 'win32') {
            exec(`start "" "${url}"`, { windowsHide: true }, () => {});
        } else if (process.platform === 'darwin') {
            exec(`open "${url}"`, () => {});
        } else {
            exec(`xdg-open "${url}"`, () => {});
        }
    } catch { /* opening the browser is best-effort */ }
}

function startDashboard() {
    const app = createDashboardServer();
    app.listen(PORT, () => {
        console.log(`MasterWal dashboard: http://localhost:${PORT}`);
        openDashboardInBrowser();
    });

    setInterval(() => {
        botManager.tickSchedule().catch((error) => {
            logger.error('Schedule tick failed', { error: error.message });
        });
    }, 10000);

    botManager.tickSchedule().catch(() => {});
}

module.exports = { createDashboardServer, startDashboard, PORT };
