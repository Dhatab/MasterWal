const { startDashboard } = require('./dashboard/server');
const logger = require('./utils/logger');

let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) {
        process.exit(0);
        return;
    }
    shuttingDown = true;
    logger.info(`Received ${signal} — stopping bot and exiting...`);
    // Never hang the terminal: force-exit if a graceful stop stalls.
    const force = setTimeout(() => process.exit(0), 8000);
    force.unref();
    try {
        const botManager = require('./bot/BotManager');
        await botManager.stop();
    } catch (_) { /* ignore */ }
    clearTimeout(force);
    process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

startDashboard();
logger.info('Dashboard server started');
