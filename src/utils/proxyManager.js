class ProxyManager {
    constructor(proxies = []) {
        this.proxies = proxies.filter(Boolean);
        this.currentIndex = 0;
    }

    getNextProxy() {
        // Always return null - no proxies
        return null;
    }

    async anonymizeProxy(proxy) {
        return null;
    }
}

module.exports = ProxyManager;