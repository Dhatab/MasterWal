function getNowInTimezone(timezone = 'America/New_York') {
    return new Date(new Date().toLocaleString('en-US', { timeZone: timezone }));
}

function parseTimeToMinutes(hhmm) {
    if (!hhmm || typeof hhmm !== 'string') return null;
    const parts = hhmm.trim().split(':');
    if (parts.length < 2) return null;
    const hours = parseInt(parts[0], 10);
    const minutes = parseInt(parts[1], 10);
    if (Number.isNaN(hours) || Number.isNaN(minutes)) return null;
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
    return hours * 60 + minutes;
}

function formatMinutes(minutes) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function isWithinScheduleWindow({ scheduleEnabled, scheduleStart, scheduleEnd, scheduleTimezone }) {
    if (!scheduleEnabled) {
        return { within: true, enabled: false };
    }

    const start = parseTimeToMinutes(scheduleStart);
    const end = parseTimeToMinutes(scheduleEnd);
    if (start == null || end == null) {
        return { within: true, enabled: true, invalid: true };
    }

    const now = getNowInTimezone(scheduleTimezone || 'America/New_York');
    const nowMinutes = now.getHours() * 60 + now.getMinutes();

    let within;
    if (start < end) {
        within = nowMinutes >= start && nowMinutes < end;
    } else if (start > end) {
        within = nowMinutes >= start || nowMinutes < end;
    } else {
        within = false;
    }

    return {
        within,
        enabled: true,
        nowMinutes,
        start,
        end,
        timezone: scheduleTimezone || 'America/New_York',
    };
}

function getScheduleStatus(config, { paused = false } = {}) {
    const window = isWithinScheduleWindow(config);
    if (!window.enabled) {
        return {
            enabled: false,
            withinWindow: true,
            paused: false,
            message: 'Schedule off — bot runs when you start it',
        };
    }

    if (window.invalid) {
        return {
            enabled: true,
            withinWindow: true,
            invalid: true,
            paused: false,
            message: 'Invalid schedule times — fix start/end in Monitor Settings',
        };
    }

    const startLabel = formatMinutes(window.start);
    const endLabel = formatMinutes(window.end);
    const tz = window.timezone;

    if (paused && window.within) {
        return {
            enabled: true,
            withinWindow: true,
            paused: true,
            scheduleStart: startLabel,
            scheduleEnd: endLabel,
            timezone: tz,
            message: `Schedule window active — auto-start paused (you stopped manually). Click Start Bot to resume.`,
        };
    }

    if (window.within) {
        return {
            enabled: true,
            withinWindow: true,
            paused: false,
            scheduleStart: startLabel,
            scheduleEnd: endLabel,
            timezone: tz,
            message: `Monitor window active (${startLabel}–${endLabel} ${tz})`,
        };
    }

    return {
        enabled: true,
        withinWindow: false,
        paused: false,
        scheduleStart: startLabel,
        scheduleEnd: endLabel,
        timezone: tz,
        message: `Outside monitor window — auto-starts ${startLabel}–${endLabel} ${tz}`,
    };
}

module.exports = {
    getNowInTimezone,
    parseTimeToMinutes,
    isWithinScheduleWindow,
    getScheduleStatus,
};
