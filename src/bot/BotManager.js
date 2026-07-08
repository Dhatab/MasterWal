const loadConfig = require('../config/loadConfig');
const MasterWal = require('../MasterWal');
const logger = require('../utils/logger');
const { isWithinScheduleWindow } = require('../utils/schedule');

class BotManager {
    constructor() {
        this.bot = null;
        this.state = 'stopped';
        this.lastError = null;
        this.startedAt = null;
        this.lastScheduleActionAt = 0;
        this.schedulePausedUntilWindowEnd = false;
        this._lock = Promise.resolve();
    }

    _runExclusive(fn) {
        const next = this._lock.then(() => fn());
        this._lock = next.catch(() => {});
        return next;
    }

    async checkChrome() {
        const chromeLauncher = require('../services/ChromeLauncher');
        return chromeLauncher.getStatus(loadConfig());
    }

    getStatus() {
        const runtime = this.bot?.getRuntimeStatus?.() || null;
        return {
            state: this.state,
            lastError: this.lastError,
            startedAt: this.startedAt,
            runtime,
            schedulePaused: this.schedulePausedUntilWindowEnd,
        };
    }

    async start(source = 'manual') {
        return this._runExclusive(async () => {
            if (this.state === 'stopping') {
                throw new Error('Bot is still stopping — wait a moment and try again');
            }
            if (this.state === 'running' || this.state === 'starting') {
                throw new Error('Bot is already running — stop it first before starting again');
            }

            if (source === 'manual') {
                this.schedulePausedUntilWindowEnd = false;
            }

            this.state = 'starting';
            this.lastError = null;

            try {
                this.bot = new MasterWal(loadConfig());
                await this.bot.startMonitoring();
                this.state = 'running';
                this.startedAt = new Date().toISOString();
                if (source === 'schedule') {
                    logger.warn('Bot auto-started — monitor schedule window opened');
                }
            } catch (error) {
                this.state = 'error';
                this.lastError = error.message;
                this.bot = null;
                logger.error('Failed to start bot', { error: error.message });
                throw error;
            }
        });
    }

    async stop(source = 'manual') {
        return this._runExclusive(async () => {
            if (this.state === 'stopped' || this.state === 'stopping') return;

            this.state = 'stopping';

            try {
                if (this.bot) {
                    await this.bot.shutdown();
                }
            } finally {
                this.bot = null;
                this.state = 'stopped';
                this.startedAt = null;
                if (source === 'schedule') {
                    logger.warn('Bot auto-stopped — monitor schedule window ended');
                } else {
                    const config = loadConfig();
                    if (config.scheduleEnabled) {
                        const window = isWithinScheduleWindow(config);
                        if (window.enabled && window.within) {
                            this.schedulePausedUntilWindowEnd = true;
                            this.lastScheduleActionAt = Date.now();
                            logger.warn('Bot stopped manually — auto-start paused until schedule window ends');
                        }
                    }
                }
            }
        });
    }

    reloadSettings() {
        if (!this.bot || this.state !== 'running') {
            return { reloaded: false, reason: 'bot_not_running' };
        }

        this.bot.applyConfig(loadConfig());
        if (this.bot.apiService?.lastLoggedStock) {
            this.bot.apiService.lastLoggedStock.clear();
        }
        return { reloaded: true };
    }

    async tickSchedule() {
        const config = loadConfig();
        if (!config.scheduleEnabled) return;

        const window = isWithinScheduleWindow(config);
        if (window.invalid) return;

        if (!window.within) {
            this.schedulePausedUntilWindowEnd = false;
        }

        const now = Date.now();
        if (now - this.lastScheduleActionAt < 15000) return;

        if (window.within && this.state === 'stopped' && !this.schedulePausedUntilWindowEnd) {
            this.lastScheduleActionAt = now;
            try {
                await this.start('schedule');
            } catch (error) {
                logger.error('Scheduled auto-start failed', { error: error.message });
            }
            return;
        }

        if (!window.within && (this.state === 'running' || this.state === 'starting')) {
            this.lastScheduleActionAt = now;
            await this.stop('schedule');
        }
    }
}

module.exports = new BotManager();
