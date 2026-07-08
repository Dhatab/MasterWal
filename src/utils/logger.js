const winston = require('winston');
const Transport = require('winston-transport');
const path = require('path');
const logBus = require('./logBus');

class LogBusTransport extends Transport {
    log(info, callback) {
        logBus.publish({
            level: info.level,
            message: info.message,
            timestamp: info.timestamp,
        });
        callback();
    }
}

const logger = winston.createLogger({
    level: 'info',
    format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.errors({ stack: true }),
        winston.format.json()
    ),
    transports: [
        new winston.transports.File({
            filename: path.join(__dirname, '../../logs/error.log'),
            level: 'error',
        }),
        new winston.transports.File({
            filename: path.join(__dirname, '../../logs/combined.log'),
        }),
        new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.simple()
            ),
        }),
        new LogBusTransport(),
    ],
});

module.exports = logger;
