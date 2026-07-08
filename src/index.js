const loadConfig = require('./config/loadConfig');
const MasterWal = require('./MasterWal');
const logger = require('./utils/logger');

async function main() {
    const bot = new MasterWal(loadConfig());
    let shutdownInProgress = false;

    const gracefulShutdown = async (signal) => {
        if (shutdownInProgress) return;
        shutdownInProgress = true;
        logger.info(`Received ${signal}, shutting down gracefully...`);
        try {
            await bot.shutdown();
            process.exit(0);
        } catch (error) {
            logger.error('Error during shutdown', { error: error.message });
            process.exit(1);
        }
    };

    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

    try {
        await bot.startMonitoring();
    } catch (err) {
        logger.error('Fatal startup error', { error: err.message });
        process.exit(1);
    }
}

main();
