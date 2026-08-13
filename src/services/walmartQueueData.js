/**
 * Shared Walmart queue / qpdata helpers used by monitoring (detect drop) and
 * the buyer queue join path (issueTicket + /qp confirmation).
 */

function tryParseJson(raw) {
    if (raw == null || raw === '') return null;
    try {
        return JSON.parse(raw);
    } catch {
        try {
            return JSON.parse(decodeURIComponent(raw));
        } catch {
            return null;
        }
    }
}

function extractQpData(url, html) {
    const u = String(url || '');
    const h = String(html || '');

    const fromUrl = u.match(/[?&#]qpdata=([^&#]+)/i);
    if (fromUrl?.[1]) {
        const parsed = tryParseJson(fromUrl[1]);
        if (parsed && typeof parsed === 'object') return parsed;
    }

    // Attribute only — do not scrape bundled JS for /qp?qpdata= (false waiting rooms).
    const fromHtmlAttr = h.match(/qpdata=["']([^"']+)["']/i);
    if (fromHtmlAttr?.[1]) {
        const parsed = tryParseJson(fromHtmlAttr[1]);
        if (parsed && typeof parsed === 'object' && looksLikeQpData(parsed)) return parsed;
    }

    return null;
}

function looksLikeQpData(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (obj.queue || obj.queueId || obj.queueName) return true;
    if (obj.ticket || obj.ticketId) return true;
    if (typeof obj.url === 'string' && /issueTicket|\/qp/i.test(obj.url)) return true;
    if (obj.qpdata || obj.qpData) return true;
    return false;
}

function isTicketErrorPayload(json) {
    if (!json || typeof json !== 'object') return false;
    if (json.success === false || json.ok === false) return true;
    if (json.error || json.errors) return true;
    const status = String(json.status || json.state || '').toLowerCase();
    return status === 'error' || status === 'failed' || status === 'denied';
}

function absoluteWalmartUrl(url) {
    const u = String(url || '').trim();
    if (!u) return null;
    if (u.startsWith('http://') || u.startsWith('https://')) return u;
    if (u.startsWith('//')) return `https:${u}`;
    if (u.startsWith('/')) return `https://www.walmart.com${u}`;
    return null;
}

function isQueueItUrl(url) {
    return /queue-it\.net/i.test(String(url || ''));
}

function isQueuePageUrl(url) {
    const u = String(url || '');
    return /\/qp(\?|$|\/)/i.test(u) || /[?&]qpdata=/i.test(u) || isQueueItUrl(u);
}

function resolveQueueUrl(itemId, finalUrl, html, qpData) {
    const u = String(finalUrl || '');
    if (isQueuePageUrl(u)) {
        return u.startsWith('http') ? u : `https://www.walmart.com${u.startsWith('/') ? u : `/${u}`}`;
    }

    if (looksLikeQpData(qpData)) {
        return buildQpWaitingRoomUrl(qpData);
    }

    return null;
}

function resolveIssueTicketUrl(qpData, queueUrl) {
    if (qpData && typeof qpData === 'object') {
        const direct = qpData.url || qpData.ticketUrl || qpData.issueTicketUrl;
        const resolved = normalizeIssueTicketUrl(direct);
        if (resolved) return resolved;
        const queueId = qpData.queue || qpData.queueId || qpData.queueName;
        if (queueId) {
            return `https://q-api.www.walmart.com/issueTicket?queue=${encodeURIComponent(String(queueId))}`;
        }
    }

    const fromUrl = String(queueUrl || '').match(/https?:\/\/[^"'<\s]*issueTicket[^"'<\s]*/i);
    if (fromUrl?.[0]) return fromUrl[0];

    return null;
}

function normalizeIssueTicketUrl(direct) {
    if (typeof direct !== 'string' || !/issueTicket/i.test(direct)) return null;
    const t = direct.trim();
    if (t.startsWith('http://') || t.startsWith('https://')) return t;
    if (t.startsWith('//')) return `https:${t}`;
    if (t.startsWith('/')) {
        if (/^\/issueTicket/i.test(t)) return `https://q-api.www.walmart.com${t}`;
        return `https://www.walmart.com${t}`;
    }
    if (/^(q-api\.www\.walmart\.com|www\.walmart\.com)/i.test(t)) return `https://${t}`;
    return `https://q-api.www.walmart.com/${t.replace(/^\//, '')}`;
}

function buildQpWaitingRoomUrl(qpData) {
    if (!looksLikeQpData(qpData)) return null;
    try {
        return `https://www.walmart.com/qp?qpdata=${encodeURIComponent(JSON.stringify(qpData))}`;
    } catch {
        return null;
    }
}

function queueIdentity(qpData, url) {
    const qp = looksLikeQpData(qpData) ? qpData : extractQpData(url, '');
    const id = qp?.queue || qp?.queueId || qp?.queueName || qp?.ticket || qp?.ticketId;
    if (id) return String(id);
    const u = String(url || '');
    const m = u.match(/[?&]qpdata=([^&]+)/i);
    if (m?.[1]) return m[1].slice(0, 160);
    return null;
}

function pickTicketWaitingRoomUrl(ticketJson, ticketText, qpData, queueUrl) {
    const json = ticketJson && typeof ticketJson === 'object' ? ticketJson : null;
    const candidates = [
        json?.redirectUrl,
        json?.redirect_url,
        json?.redirect,
        json?.waitingRoomUrl,
        json?.qpUrl,
        json?.queueUrl,
        json?.targetUrl,
        json?.location,
    ];
    for (const c of candidates) {
        if (typeof c !== 'string') continue;
        const abs = absoluteWalmartUrl(c) || c;
        if (isQueuePageUrl(abs)) return abs;
    }

    const nested = json?.qpdata || json?.qpData || (looksLikeQpData(json) ? json : null);
    const fromNested = buildQpWaitingRoomUrl(nested);
    if (fromNested) return fromNested;

    const fromText = extractQpData('', ticketText || '');
    const fromTextUrl = buildQpWaitingRoomUrl(fromText);
    if (fromTextUrl) return fromTextUrl;

    // Ticket may only set cookies — use the monitor's real /qp URL, never junk qp.
    if (isQueuePageUrl(queueUrl)) {
        return absoluteWalmartUrl(queueUrl) || String(queueUrl);
    }
    if (looksLikeQpData(qpData)) return buildQpWaitingRoomUrl(qpData);
    return null;
}

module.exports = {
    tryParseJson,
    extractQpData,
    looksLikeQpData,
    isTicketErrorPayload,
    resolveQueueUrl,
    resolveIssueTicketUrl,
    buildQpWaitingRoomUrl,
    pickTicketWaitingRoomUrl,
    queueIdentity,
    isQueuePageUrl,
    isQueueItUrl,
};
