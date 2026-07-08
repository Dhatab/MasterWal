const { startDashboard } = require('./dashboard/server');
const logger = require('./utils/logger');

process.on('SIGINT', async () => {
    const botManager = require('./bot/BotManager');
    await botManager.stop().catch(() => {});
    process.exit(0);
});

startDashboard();
logger.info('Dashboard server started');
