const { EventEmitter } = require('events');

class LogBus extends EventEmitter {
    publish(entry) {
        this.emit('log', entry);
    }
}

module.exports = new LogBus();
