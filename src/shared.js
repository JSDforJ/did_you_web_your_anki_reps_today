(function (root, factory) {
  const api = factory();
  root.AnkiGateShared = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STORAGE_KEYS = Object.freeze({
    RULES: 'rules',
    STATE: 'runtimeState',
    SETTINGS: 'settings',
    STATISTICS: 'statistics',
  });

  const DEFAULT_SETTINGS = Object.freeze({
    ankiConnectUrl: 'http://127.0.0.1:8765/',
    apiKey: '',
    syncBeforeAndAfter: true,
    trackStatistics: false,
  });

  const TIMINGS = Object.freeze({
    TICK_MS: 5000,
    POLL_MS: 3000,
    MAX_TICK_ELAPSED_MS: 30000,
    ANKI_TIMEOUT_MS: 3500,
    PRESS_FLUSH_MS: 250,
    URL_CHECK_MS: 500,
  });

  const SCOPES = Object.freeze({
    SITE: 'site',
    GLOBAL: 'global',
  });

  const TRIGGERS = Object.freeze({
    TIME: 'time',
    PRESS: 'press',
    PAGE_LOAD: 'page_load',
  });

  function normalizeSitePattern(input) {
    if (typeof input !== 'string') return '';

    let value = input.trim().toLowerCase();
    if (!value) return '';

    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    value = value.replace(/^\/\//, '');
    value = value.split(/[/?#]/, 1)[0];
    value = value.replace(/^[^@]*@/, '');
    if (value.startsWith('[')) return '';
    value = value.replace(/:\d+$/, '');
    value = value.replace(/^\*\./, '');
    value = value.replace(/^www\./, '');
    value = value.replace(/\.+$/, '');

    if (!value) return '';

    if (/[^\x00-\x7f]/.test(value)) {
      try {
        value = new URL(`http://${value}`).hostname;
      } catch {
        return '';
      }
    }

    if (value.length > 253) return '';
    if (!/^[a-z0-9.-]+$/.test(value)) return '';

    const labels = value.split('.');
    const invalid = labels.some(
      (label) =>
        !label ||
        label.length > 63 ||
        label.startsWith('-') ||
        label.endsWith('-'),
    );

    return invalid ? '' : value;
  }

  function normalizeHostname(hostname) {
    if (typeof hostname !== 'string') return '';
    return hostname
      .trim()
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.+$/, '');
  }

  function hostMatchesPattern(hostname, pattern) {
    const host = normalizeHostname(hostname);
    const site = normalizeSitePattern(pattern);
    if (!host || !site) return false;
    return host === site || host.endsWith(`.${site}`);
  }

  function normalizeScope(value) {
    return value === SCOPES.GLOBAL ? SCOPES.GLOBAL : SCOPES.SITE;
  }

  function normalizeTrigger(value) {
    if (value === TRIGGERS.PRESS) return TRIGGERS.PRESS;
    if (value === TRIGGERS.PAGE_LOAD) return TRIGGERS.PAGE_LOAD;
    return TRIGGERS.TIME;
  }

  function normalizeRule(raw) {
    if (!raw || typeof raw !== 'object') return null;

    const scope = normalizeScope(raw.scope);
    const trigger = normalizeTrigger(raw.trigger);
    const pattern =
      scope === SCOPES.GLOBAL ? '' : normalizeSitePattern(raw.pattern);
    const repsRequired = Math.floor(Number(raw.repsRequired));

    if (scope === SCOPES.SITE && !pattern) return null;
    if (!Number.isFinite(repsRequired) || repsRequired < 1) return null;

    let intervalMinutes = Number(raw.intervalMinutes);
    let triggerCount = 1;

    if (trigger === TRIGGERS.TIME) {
      if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) {
        return null;
      }
    } else {
      const rawTriggerCount =
        raw.triggerCount === undefined ||
        raw.triggerCount === null ||
        raw.triggerCount === ''
          ? 1
          : Number(raw.triggerCount);
      if (!Number.isInteger(rawTriggerCount) || rawTriggerCount < 1) {
        return null;
      }
      triggerCount = rawTriggerCount;
      intervalMinutes = 0;
    }

    return {
      id: String(raw.id || ''),
      scope,
      pattern,
      trigger,
      intervalMinutes: trigger === TRIGGERS.TIME ? intervalMinutes : 0,
      triggerCount: trigger === TRIGGERS.TIME ? 1 : triggerCount,
      repsRequired,
      enabled: raw.enabled !== false,
    };
  }

  function findMatchingRules(rules, hostname) {
    if (!Array.isArray(rules)) return [];

    const host = normalizeHostname(hostname);
    const globalRules = [];
    const siteRules = [];

    for (const candidate of rules) {
      if (!candidate || candidate.enabled === false) continue;
      const rule = normalizeRule(candidate);
      if (!rule) continue;

      if (rule.scope === SCOPES.GLOBAL) {
        globalRules.push(rule);
      } else if (host && hostMatchesPattern(host, rule.pattern)) {
        siteRules.push(rule);
      }
    }

    let matchingSiteRules = [];
    if (siteRules.length > 0) {
      const mostSpecificLength = Math.max(
        ...siteRules.map((rule) => rule.pattern.length),
      );
      matchingSiteRules = siteRules.filter(
        (rule) => rule.pattern.length === mostSpecificLength,
      );
    }

    return [...globalRules, ...matchingSiteRules];
  }

  function findMatchingRule(rules, hostname) {
    return findMatchingRules(rules, hostname)[0] || null;
  }

  function ruleIntervalMs(rule) {
    const minutes = Number(rule && rule.intervalMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) return 0;
    return Math.max(1000, Math.round(minutes * 60 * 1000));
  }

  function ruleTriggerCount(rule) {
    const count = Math.floor(Number(rule && rule.triggerCount));
    return Number.isFinite(count) && count >= 1 ? count : 1;
  }

  function createRuleState() {
    return {
      accumulatedMs: 0,
      eventCount: 0,
      blocked: false,
      baselineReps: null,
      blockedAt: null,
      unlockedAt: null,
      blockedHost: '',
    };
  }

  function createStatCounters() {
    return {
      activeMs: 0,
      clicks: 0,
      pageLoads: 0,
      blocks: 0,
      blockedMs: 0,
      unlocks: 0,
      reviews: 0,
    };
  }

  function normalizeStatCounters(raw) {
    const counters = createStatCounters();
    if (!raw || typeof raw !== 'object') return counters;

    for (const key of Object.keys(counters)) {
      const value = Number(raw[key]);
      counters[key] =
        Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    }
    return counters;
  }

  function createStatistics(now) {
    const timestamp = Number(now);
    return {
      since:
        Number.isFinite(timestamp) && timestamp > 0
          ? Math.floor(timestamp)
          : Date.now(),
      global: createStatCounters(),
      sites: {},
      rules: {},
    };
  }

  function normalizeStatistics(raw) {
    const stats = createStatistics();
    if (!raw || typeof raw !== 'object') return stats;

    const since = Number(raw.since);
    if (Number.isFinite(since) && since > 0) {
      stats.since = Math.floor(since);
    }
    stats.global = normalizeStatCounters(raw.global);

    if (raw.sites && typeof raw.sites === 'object') {
      for (const [site, counters] of Object.entries(raw.sites)) {
        const key = normalizeHostname(site);
        if (!key) continue;
        stats.sites[key] = normalizeStatCounters(counters);
      }
    }

    if (raw.rules && typeof raw.rules === 'object') {
      for (const [ruleId, counters] of Object.entries(raw.rules)) {
        if (!ruleId) continue;
        stats.rules[String(ruleId)] = normalizeStatCounters(counters);
      }
    }

    return stats;
  }

  function normalizeRuleState(raw) {
    const base = createRuleState();
    if (!raw || typeof raw !== 'object') return base;

    const accumulatedMs = Number(raw.accumulatedMs);
    const eventCount = Number(raw.eventCount);
    const baselineReps =
      raw.baselineReps === null || raw.baselineReps === undefined
        ? null
        : Number(raw.baselineReps);

    return {
      accumulatedMs:
        Number.isFinite(accumulatedMs) && accumulatedMs > 0
          ? accumulatedMs
          : 0,
      eventCount:
        Number.isFinite(eventCount) && eventCount > 0
          ? Math.floor(eventCount)
          : 0,
      blocked: raw.blocked === true,
      baselineReps:
        baselineReps !== null && Number.isFinite(baselineReps)
          ? Math.max(0, Math.floor(baselineReps))
          : null,
      blockedAt:
        typeof raw.blockedAt === 'number' && Number.isFinite(raw.blockedAt)
          ? raw.blockedAt
          : null,
      unlockedAt:
        typeof raw.unlockedAt === 'number' && Number.isFinite(raw.unlockedAt)
          ? raw.unlockedAt
          : null,
      blockedHost:
        typeof raw.blockedHost === 'string'
          ? normalizeHostname(raw.blockedHost)
          : '',
    };
  }

  function isValidAnkiUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return false;

    try {
      const parsed = new URL(value.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return false;
      }
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost';
    } catch {
      return false;
    }
  }

  function normalizeAnkiUrl(value) {
    if (!isValidAnkiUrl(value)) return DEFAULT_SETTINGS.ankiConnectUrl;
    const parsed = new URL(value.trim());
    if (!parsed.pathname || parsed.pathname === '') parsed.pathname = '/';
    return parsed.href;
  }

  function normalizeSettings(raw) {
    const input = raw && typeof raw === 'object' ? raw : {};
    return {
      ankiConnectUrl: normalizeAnkiUrl(input.ankiConnectUrl),
      apiKey: typeof input.apiKey === 'string' ? input.apiKey.trim() : '',
      syncBeforeAndAfter: input.syncBeforeAndAfter !== false,
      trackStatistics: input.trackStatistics === true,
    };
  }

  function formatMinutes(minutes) {
    const value = Number(minutes);
    if (!Number.isFinite(value)) return '—';
    return `${Number.isInteger(value) ? value : value.toFixed(1)} min`;
  }

  function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor(Number(ms) / 1000));
    if (!Number.isFinite(totalSeconds)) return '0s';
    if (totalSeconds < 60) return `${totalSeconds}s`;

    const totalMinutes = Math.floor(totalSeconds / 60);
    if (totalMinutes < 60) return `${totalMinutes}m`;

    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }

  function describeTrigger(rule) {
    if (!rule) return '';

    if (rule.trigger === TRIGGERS.PRESS) {
      const count = ruleTriggerCount(rule);
      return count === 1
        ? 'Every click'
        : `Every ${count} clicks`;
    }

    if (rule.trigger === TRIGGERS.PAGE_LOAD) {
      const count = ruleTriggerCount(rule);
      return count === 1
        ? 'Every page load'
        : `Every ${count} page loads`;
    }

    return `Every ${formatMinutes(rule.intervalMinutes)}`;
  }

  function describeScope(rule) {
    if (!rule) return '';
    return rule.scope === SCOPES.GLOBAL ? 'All browsing' : rule.pattern;
  }

  function isCountablePointerEvent(event) {
    if (!event || typeof event !== 'object') return false;
    const pointerType = event.pointerType || 'mouse';
    if (pointerType !== 'mouse' && pointerType !== 'touch') return false;
    if (pointerType === 'mouse' && event.button !== 0) return false;
    return true;
  }

  return Object.freeze({
    STORAGE_KEYS,
    DEFAULT_SETTINGS,
    TIMINGS,
    SCOPES,
    TRIGGERS,
    normalizeSitePattern,
    normalizeHostname,
    hostMatchesPattern,
    normalizeScope,
    normalizeTrigger,
    normalizeRule,
    findMatchingRules,
    findMatchingRule,
    ruleIntervalMs,
    ruleTriggerCount,
    createRuleState,
    normalizeRuleState,
    createStatCounters,
    normalizeStatCounters,
    createStatistics,
    normalizeStatistics,
    isValidAnkiUrl,
    normalizeAnkiUrl,
    normalizeSettings,
    formatMinutes,
    formatDuration,
    describeTrigger,
    describeScope,
    isCountablePointerEvent,
  });
});
