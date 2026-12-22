if (typeof importScripts === 'function') {
  importScripts('shared.js');
}

const Shared = globalThis.AnkiGateShared;
const api = globalThis.browser ?? globalThis.chrome;
const storageArea = api.storage.local;
const COMPANION_URL = 'http://127.0.0.1:8766/show';
const COMPANION_PROGRESS_URL = 'http://127.0.0.1:8766/progress';
const COMPANION_WAIT_URL = 'http://127.0.0.1:8766/wait';
const COMPANION_TIMEOUT_MS = 800;
const COMPANION_WAIT_TIMEOUT_MS = 25000;

let companionWatchRunning = false;
let companionWatchController = null;
let companionWatchGeneration = 0;

let stateQueue = Promise.resolve();

function withStateLock(task) {
  const run = stateQueue.then(task, task);
  stateQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function errorMessage(error) {
  if (error && typeof error.message === 'string') return error.message;
  return String(error);
}

async function getRules() {
  const stored = await storageArea.get(Shared.STORAGE_KEYS.RULES);
  const rules = stored && stored[Shared.STORAGE_KEYS.RULES];
  if (!Array.isArray(rules)) return [];
  return rules.map(Shared.normalizeRule).filter(Boolean);
}

async function getSettings() {
  const stored = await storageArea.get(Shared.STORAGE_KEYS.SETTINGS);
  const settings = stored && stored[Shared.STORAGE_KEYS.SETTINGS];
  return Shared.normalizeSettings(settings);
}

async function getStateMap() {
  const stored = await storageArea.get(Shared.STORAGE_KEYS.STATE);
  const runtimeState = stored && stored[Shared.STORAGE_KEYS.STATE];
  return runtimeState && typeof runtimeState === 'object'
    ? { ...runtimeState }
    : {};
}

async function saveStateMap(runtimeState) {
  await storageArea.set({ [Shared.STORAGE_KEYS.STATE]: runtimeState });
}

async function getStatistics() {
  const stored = await storageArea.get(Shared.STORAGE_KEYS.STATISTICS);
  const raw = stored && stored[Shared.STORAGE_KEYS.STATISTICS];
  return Shared.normalizeStatistics(raw);
}

async function saveStatistics(statistics) {
  await storageArea.set({ [Shared.STORAGE_KEYS.STATISTICS]: statistics });
}

function ensureStatBucket(map, key) {
  if (!map || typeof map !== 'object' || !key) return null;
  if (!map[key]) map[key] = Shared.createStatCounters();
  return map[key];
}

function addStatValue(bucket, counter, amount) {
  if (!bucket || !counter) return false;
  const value = Math.floor(Number(amount));
  if (!Number.isFinite(value) || value <= 0) return false;
  bucket[counter] = (Number(bucket[counter]) || 0) + value;
  return true;
}

function addToStatScopes(stats, siteKey, ruleId, counter, amount) {
  if (!stats) return false;
  let changed = false;
  if (addStatValue(stats.global, counter, amount)) changed = true;
  if (addStatValue(ensureStatBucket(stats.sites, siteKey), counter, amount)) {
    changed = true;
  }
  if (addStatValue(ensureStatBucket(stats.rules, ruleId), counter, amount)) {
    changed = true;
  }
  return changed;
}

async function ankiRequest(settings, action, params) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Shared.TIMINGS.ANKI_TIMEOUT_MS,
  );

  try {
    const body = {
      action,
      version: 6,
      params: params || {},
    };
    if (settings.apiKey) body.key = settings.apiKey;

    const response = await fetch(settings.ankiConnectUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`AnkiConnect returned HTTP ${response.status}`);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error('AnkiConnect returned invalid JSON');
    }

    if (!payload || typeof payload !== 'object') {
      throw new Error('AnkiConnect returned an invalid response');
    }
    if (payload.error) {
      throw new Error(String(payload.error));
    }

    return payload.result;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('AnkiConnect request timed out');
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
}

async function getTodayCount(settings) {
  const shouldSync = settings.syncBeforeAndAfter;
  if (shouldSync) {
    await ankiRequest(settings, 'sync', {});
  }
  const result = await ankiRequest(settings, 'getNumCardsReviewedToday', {});
  const count = Number(result);
  if (!Number.isFinite(count)) {
    throw new Error('AnkiConnect returned an invalid review count');
  }
  if (shouldSync) {
    await ankiRequest(settings, 'sync', {});
  }
  return Math.max(0, Math.floor(count));
}

async function getAvailableReviewCount(settings) {
  const deckNames = await ankiRequest(settings, 'deckNames', {});
  if (!Array.isArray(deckNames)) {
    throw new Error('AnkiConnect returned an invalid deck list');
  }
  const topLevelDecks = deckNames.filter(
    (name) => typeof name === 'string' && name && !name.includes('::'),
  );
  if (topLevelDecks.length === 0) return 0;

  const stats = await ankiRequest(settings, 'getDeckStats', {
    decks: topLevelDecks,
  });
  if (!stats || typeof stats !== 'object') {
    throw new Error('AnkiConnect returned invalid deck statistics');
  }

  let available = 0;
  for (const deckStats of Object.values(stats)) {
    if (!deckStats || typeof deckStats !== 'object') continue;
    for (const key of ['new_count', 'learn_count', 'review_count']) {
      const count = Number(deckStats[key]);
      if (Number.isFinite(count) && count > 0) {
        available += Math.floor(count);
      }
    }
  }
  return available;
}

function makeStatus(rule, state, extra) {
  const intervalMs = Shared.ruleIntervalMs(rule);
  const triggerCount = Shared.ruleTriggerCount(rule);
  const status = {
    id: rule.id,
    rule: { ...rule },
    scope: rule.scope,
    pattern: rule.pattern,
    trigger: rule.trigger,
    intervalMinutes: rule.intervalMinutes,
    intervalMs,
    triggerCount,
    repsRequired: rule.repsRequired,
    accumulatedMs: state.accumulatedMs,
    eventCount: state.eventCount,
    remainingMs:
      rule.trigger === Shared.TRIGGERS.TIME
        ? Math.max(0, intervalMs - state.accumulatedMs)
        : 0,
    remainingEvents:
      rule.trigger === Shared.TRIGGERS.TIME
        ? 0
        : Math.max(0, triggerCount - state.eventCount),
    blocked: state.blocked,
    baselineReps: state.baselineReps,
    blockedAt: state.blockedAt,
    unlockedAt: state.unlockedAt,
    todayReps: null,
    repsDone: null,
    repsRemaining: null,
    ankiError: null,
  };

  return Object.assign(status, extra || {});
}

function emptyResult() {
  return { ok: true, matched: false, rules: [] };
}

function resultFor(rules, stateMap, extras) {
  if (rules.length === 0) return emptyResult();
  return {
    ok: true,
    matched: true,
    rules: rules.map((rule) =>
      makeStatus(
        rule,
        Shared.normalizeRuleState(stateMap[rule.id]),
        extras && extras.get(rule.id),
      ),
    ),
  };
}

async function handleGetStatus(message) {
  const host = typeof message.host === 'string' ? message.host : '';

  return withStateLock(async () => {
    const rules = Shared.findMatchingRules(await getRules(), host);
    if (rules.length === 0) return emptyResult();
    const stateMap = await getStateMap();
    return resultFor(rules, stateMap);
  });
}

async function handleTrigger(message) {
  const host = typeof message.host === 'string' ? message.host : '';
  const siteKey = Shared.normalizeHostname(host);
  const now = Date.now();
  const elapsedMs =
    message.type === 'TICK'
      ? Math.min(
          Math.max(0, Number(message.elapsedMs) || 0),
          Shared.TIMINGS.MAX_TICK_ELAPSED_MS,
        )
      : 0;
  const pressCount =
    message.type === 'PRESS'
      ? Math.max(0, Math.floor(Number(message.count) || 0))
      : 0;

  let eventCounter = null;
  let eventAmount = 0;
  if (message.type === 'TICK' && elapsedMs > 0) {
    eventCounter = 'activeMs';
    eventAmount = elapsedMs;
  } else if (message.type === 'PRESS' && pressCount > 0) {
    eventCounter = 'clicks';
    eventAmount = pressCount;
  } else if (message.type === 'PAGE_LOAD') {
    eventCounter = 'pageLoads';
    eventAmount = 1;
  }

  return withStateLock(async () => {
    const rules = Shared.findMatchingRules(await getRules(), host);
    if (rules.length === 0) return emptyResult();

    const settings = await getSettings();
    const stats = settings.trackStatistics ? await getStatistics() : null;
    let statsDirty = false;
    const stateMap = await getStateMap();
    const extras = new Map();
    const newlyBlocked = [];
    let dirty = false;
    let eventCounted = false;
    let blockTodayReps = null;

    for (const rule of rules) {
      const state = Shared.normalizeRuleState(stateMap[rule.id]);
      stateMap[rule.id] = state;
      if (state.blocked) continue;

      let triggered = false;
      let counted = false;

      if (
        rule.trigger === Shared.TRIGGERS.TIME &&
        message.type === 'TICK' &&
        elapsedMs > 0
      ) {
        state.accumulatedMs += elapsedMs;
        dirty = true;
        counted = true;
        const intervalMs = Shared.ruleIntervalMs(rule);
        if (intervalMs > 0 && state.accumulatedMs >= intervalMs) {
          triggered = true;
        }
      } else if (
        rule.trigger === Shared.TRIGGERS.PRESS &&
        message.type === 'PRESS' &&
        pressCount > 0
      ) {
        state.eventCount += pressCount;
        dirty = true;
        counted = true;
        if (state.eventCount >= Shared.ruleTriggerCount(rule)) {
          triggered = true;
        }
      } else if (
        rule.trigger === Shared.TRIGGERS.PAGE_LOAD &&
        message.type === 'PAGE_LOAD'
      ) {
        state.eventCount += 1;
        dirty = true;
        counted = true;
        if (state.eventCount >= Shared.ruleTriggerCount(rule)) {
          triggered = true;
        }
      }

      if (counted) {
        eventCounted = true;
        if (
          stats &&
          addStatValue(
            ensureStatBucket(stats.rules, rule.id),
            eventCounter,
            eventAmount,
          )
        ) {
          statsDirty = true;
        }
      }

      if (triggered) newlyBlocked.push({ rule, state });
    }

    if (eventCounted && stats) {
      if (addStatValue(stats.global, eventCounter, eventAmount)) {
        statsDirty = true;
      }
      if (
        addStatValue(
          ensureStatBucket(stats.sites, siteKey),
          eventCounter,
          eventAmount,
        )
      ) {
        statsDirty = true;
      }
    }

    const blockedNow = [];

    if (newlyBlocked.length > 0) {
      let baselineReps = null;
      let ankiError = null;
      try {
        baselineReps = await getTodayCount(settings);
      } catch (error) {
        ankiError = errorMessage(error);
      }

      let availableReps = null;
      if (!ankiError) {
        try {
          availableReps = await getAvailableReviewCount(settings);
        } catch {
          // If availability cannot be checked, keep the normal blocking behavior.
        }
      }

      if (availableReps === 0) {
        // No reviews are available to do, so do not block or show the popup.
        // Reset the trigger counters so the rule is eligible again later.
        for (const { rule } of newlyBlocked) {
          stateMap[rule.id] = Shared.createRuleState();
        }
        dirty = true;
      } else {
        blockTodayReps = baselineReps;

        for (const { rule, state } of newlyBlocked) {
          state.blocked = true;
          state.blockedAt = now;
          state.baselineReps = baselineReps;
          state.blockedHost = siteKey;
          extras.set(rule.id, {
            todayReps: baselineReps,
            repsDone: baselineReps === null ? null : 0,
            repsRemaining:
              baselineReps === null ? null : rule.repsRequired,
            ankiError,
          });
          if (
            stats &&
            addToStatScopes(stats, siteKey, rule.id, 'blocks', 1)
          ) {
            statsDirty = true;
          }
          blockedNow.push(rule);
        }
        dirty = true;
      }
    }

    if (dirty) await saveStateMap(stateMap);
    if (statsDirty) await saveStatistics(stats);
    const result = resultFor(rules, stateMap, extras);
    if (blockedNow.length > 0) {
      pushProgressForActiveRule(
        rules,
        stateMap,
        host,
        extras,
        blockTodayReps,
      );
    }
    return result;
  });
}

async function focusBrowser(sender) {
  const tab = sender && sender.tab;
  if (!tab) return;

  if (
    typeof tab.id === 'number' &&
    api.tabs &&
    typeof api.tabs.update === 'function'
  ) {
    try {
      await api.tabs.update(tab.id, { active: true });
    } catch {
      // The tab may have been closed before unlocking finished.
    }
  }

  if (
    typeof tab.windowId === 'number' &&
    api.windows &&
    typeof api.windows.update === 'function'
  ) {
    try {
      await api.windows.update(tab.windowId, { focused: true });
    } catch {
      // The window may have been closed before unlocking finished.
    }
  }
}

async function handleCheckUnlock(message, sender) {
  const host = typeof message.host === 'string' ? message.host : '';
  const requestedRuleId =
    typeof message.ruleId === 'string' ? message.ruleId : '';

  return withStateLock(async () => {
    const rules = Shared.findMatchingRules(await getRules(), host);
    if (rules.length === 0) return emptyResult();

    const stateMap = await getStateMap();
    const extras = new Map();
    let dirty = false;
    let unlocked = false;
    let statsToSave = null;
    let todayRepsForProgress = null;

    let target = requestedRuleId
      ? rules.find((rule) => rule.id === requestedRuleId)
      : null;
    if (!target) {
      target = rules.find(
        (rule) => Shared.normalizeRuleState(stateMap[rule.id]).blocked,
      );
    } else if (!Shared.normalizeRuleState(stateMap[target.id]).blocked) {
      target = null;
    }

    if (target) {
      const state = Shared.normalizeRuleState(stateMap[target.id]);
      stateMap[target.id] = state;
      const now = Date.now();
      const settings = await getSettings();
      let todayReps = null;
      let ankiError = null;

      try {
        todayReps = await getTodayCount(settings);
      } catch (error) {
        ankiError = errorMessage(error);
      }
      todayRepsForProgress = todayReps;

      if (ankiError === null) {
        if (state.baselineReps === null) {
          state.baselineReps = todayReps;
          dirty = true;
        }

        const repsDone = Math.max(0, todayReps - state.baselineReps);
        let availableReps = null;
        if (repsDone < target.repsRequired) {
          try {
            availableReps = await getAvailableReviewCount(settings);
          } catch (error) {
            ankiError = errorMessage(error);
          }
        }

        if (ankiError === null) {
          const noMoreAvailable = availableReps === 0;
          if (repsDone >= target.repsRequired || noMoreAvailable) {
            const blockedMs =
              state.blockedAt !== null
                ? Math.max(0, now - state.blockedAt)
                : 0;
            const statsSite = Shared.normalizeHostname(
              state.blockedHost || host,
            );
            const fresh = Shared.createRuleState();
            fresh.unlockedAt = now;
            stateMap[target.id] = fresh;
            dirty = true;
            unlocked = true;

            if (settings.trackStatistics) {
              const stats = await getStatistics();
              let statsDirty = false;
              if (
                addToStatScopes(
                  stats,
                  statsSite,
                  target.id,
                  'blockedMs',
                  blockedMs,
                )
              ) {
                statsDirty = true;
              }
              if (
                addToStatScopes(stats, statsSite, target.id, 'unlocks', 1)
              ) {
                statsDirty = true;
              }
              if (
                addToStatScopes(
                  stats,
                  statsSite,
                  target.id,
                  'reviews',
                  repsDone,
                )
              ) {
                statsDirty = true;
              }
              if (statsDirty) statsToSave = stats;
            }

            extras.set(target.id, {
              todayReps,
              repsDone,
              repsRemaining: 0,
              ankiError: null,
            });
          } else {
            extras.set(target.id, {
              todayReps,
              repsDone,
              repsRemaining: Math.max(0, target.repsRequired - repsDone),
              ankiError: null,
            });
          }
        } else {
          extras.set(target.id, {
            todayReps,
            repsDone: null,
            repsRemaining: null,
            ankiError,
          });
        }
      } else {
        extras.set(target.id, {
          todayReps: null,
          repsDone: null,
          repsRemaining: null,
          ankiError,
        });
      }
    }

    if (dirty) await saveStateMap(stateMap);
    if (statsToSave) await saveStatistics(statsToSave);
    const result = resultFor(rules, stateMap, extras);
    pushProgressForActiveRule(
      rules,
      stateMap,
      host,
      extras,
      todayRepsForProgress,
    );
    if (unlocked && !result.rules.some((status) => status.blocked)) {
      await focusBrowser(sender);
    }
    return result;
  });
}

async function handleResetRuleState(message) {
  const ruleId =
    message.ruleId === undefined || message.ruleId === null
      ? ''
      : String(message.ruleId);

  return withStateLock(async () => {
    if (!ruleId) return { ok: true };
    const stateMap = await getStateMap();
    if (Object.prototype.hasOwnProperty.call(stateMap, ruleId)) {
      const state = Shared.normalizeRuleState(stateMap[ruleId]);
      if (state.blocked) {
        const settings = await getSettings();
        if (settings.trackStatistics) {
          const blockedMs =
            state.blockedAt !== null
              ? Math.max(0, Date.now() - state.blockedAt)
              : 0;
          const stats = await getStatistics();
          if (
            addToStatScopes(
              stats,
              state.blockedHost,
              ruleId,
              'blockedMs',
              blockedMs,
            )
          ) {
            await saveStatistics(stats);
          }
        }
        delete stateMap[ruleId];
        await saveStateMap(stateMap);
        pushCompanionProgress({ active: false });
        return { ok: true };
      }
      delete stateMap[ruleId];
      await saveStateMap(stateMap);
    }
    return { ok: true };
  });
}

function companionRuleLabel(rule) {
  if (rule.scope === Shared.SCOPES.GLOBAL) return 'All browsing';
  return rule.pattern || 'this site';
}

async function sendCompanionProgress(payload) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    COMPANION_TIMEOUT_MS,
  );

  try {
    const response = await fetch(COMPANION_PROGRESS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal: controller.signal,
    });
    return Boolean(response && response.ok);
  } catch {
    // The companion add-on is optional.
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function stopCompanionWatch() {
  companionWatchRunning = false;
  companionWatchGeneration += 1;
  const controller = companionWatchController;
  companionWatchController = null;
  if (controller) {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors.
    }
  }
}

function pushCompanionProgress(payload) {
  void sendCompanionProgress(payload).then((ok) => {
    if (!ok) return;
    if (payload && payload.active === true) {
      void startCompanionWatch();
    } else if (payload && payload.active === false) {
      stopCompanionWatch();
    }
  });
}

async function notifyBlockedTabs() {
  const stateMap = await getStateMap();
  const hasBlocked = Object.values(stateMap).some(
    (state) => state && state.blocked === true,
  );
  if (!hasBlocked) return;
  if (!api.tabs || typeof api.tabs.query !== 'function') return;
  if (typeof api.tabs.sendMessage !== 'function') return;

  let tabs;
  try {
    tabs = await api.tabs.query({});
  } catch {
    return;
  }
  if (!Array.isArray(tabs)) return;

  await Promise.all(
    tabs.map((tab) => {
      if (!tab || typeof tab.id !== 'number') return undefined;
      try {
        return Promise.resolve(
          api.tabs.sendMessage(tab.id, { type: 'REVIEWS_UPDATED' }),
        ).catch(() => undefined);
      } catch {
        return undefined;
      }
    }),
  );
}

async function startCompanionWatch() {
  if (companionWatchRunning) return;
  companionWatchRunning = true;
  const generation = ++companionWatchGeneration;

  try {
    while (
      companionWatchRunning &&
      companionWatchGeneration === generation
    ) {
      const controller = new AbortController();
      companionWatchController = controller;
      const timer = setTimeout(
        () => controller.abort(),
        COMPANION_WAIT_TIMEOUT_MS,
      );
      if (timer && typeof timer.unref === 'function') timer.unref();

      let status = 0;
      let payload = null;
      try {
        const response = await fetch(COMPANION_WAIT_URL, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        });
        status =
          response && typeof response.status === 'number'
            ? response.status
            : 0;
        if (response && response.ok) {
          try {
            payload = await response.json();
          } catch {
            payload = null;
          }
        }
      } catch {
        payload = null;
      } finally {
        clearTimeout(timer);
        if (companionWatchController === controller) {
          companionWatchController = null;
        }
      }

      if (
        !companionWatchRunning ||
        companionWatchGeneration !== generation
      ) {
        break;
      }
      if (status === 404) {
        companionWatchRunning = false;
        break;
      }
      if (!payload) {
        companionWatchRunning = false;
        break;
      }
      if (payload.reviewed === true) {
        await notifyBlockedTabs();
      }
    }
  } finally {
    if (companionWatchGeneration === generation) {
      companionWatchRunning = false;
      companionWatchController = null;
    }
  }
}

function pushProgressForActiveRule(rules, stateMap, host, extras, todayReps) {
  const rule = rules.find(
    (candidate) =>
      Shared.normalizeRuleState(stateMap[candidate.id]).blocked,
  );
  if (!rule) {
    pushCompanionProgress({ active: false });
    return;
  }

  const state = Shared.normalizeRuleState(stateMap[rule.id]);
  const extra = extras && extras.get(rule.id);
  let done = null;
  if (extra && typeof extra.repsDone === 'number') {
    done = extra.repsDone;
  } else if (
    typeof todayReps === 'number' &&
    state.baselineReps !== null
  ) {
    done = Math.max(0, todayReps - state.baselineReps);
  }

  const required = Math.max(1, Number(rule.repsRequired) || 1);
  if (done !== null) {
    done = Math.max(0, Math.min(required, Math.floor(done)));
  }

  pushCompanionProgress({
    active: true,
    ruleId: rule.id,
    host: Shared.normalizeHostname(host),
    label: companionRuleLabel(rule),
    done,
    required,
  });
}

async function showAnkiWindow() {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    COMPANION_TIMEOUT_MS,
  );

  try {
    const response = await fetch(COMPANION_URL, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return false;
    const payload = await response.json();
    return Boolean(payload && payload.ok === true);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function handleOpenAnki() {
  if (await showAnkiWindow()) return { ok: true };

  return {
    ok: false,
    error:
      'Could not focus Anki. Make sure Anki is running with the optional Anki Gate Companion add-on installed and enabled.',
  };
}

async function handleClearStatistics() {
  return withStateLock(async () => {
    const now = Date.now();
    const statistics = Shared.createStatistics(now);
    const stateMap = await getStateMap();
    let stateDirty = false;

    for (const ruleId of Object.keys(stateMap)) {
      const state = Shared.normalizeRuleState(stateMap[ruleId]);
      if (state.blocked && state.blockedAt !== null) {
        state.blockedAt = now;
        stateMap[ruleId] = state;
        stateDirty = true;
      }
    }

    if (stateDirty) await saveStateMap(stateMap);
    await saveStatistics(statistics);
    return { ok: true, statistics };
  });
}

async function handleOpenPopup() {
  if (api.action && typeof api.action.openPopup === 'function') {
    try {
      await api.action.openPopup();
      return { ok: true };
    } catch {
      // Firefox can reject openPopup when there is no active toolbar context.
    }
  }

  if (api.windows && typeof api.windows.create === 'function') {
    await api.windows.create({
      url: api.runtime.getURL('popup.html'),
      type: 'popup',
      width: 460,
      height: 660,
    });
    return { ok: true };
  }

  return { ok: false, error: 'Could not open the Anki Gate popup.' };
}

async function handleMessage(message, sender) {
  if (!message || typeof message !== 'object') {
    return { ok: false, error: 'Invalid message.' };
  }

  switch (message.type) {
    case 'GET_STATUS':
      return handleGetStatus(message);
    case 'TICK':
    case 'PRESS':
    case 'PAGE_LOAD':
      return handleTrigger(message);
    case 'CHECK_UNLOCK':
      return handleCheckUnlock(message, sender);
    case 'RESET_RULE_STATE':
      return handleResetRuleState(message);
    case 'CLEAR_STATISTICS':
      return handleClearStatistics();
    case 'OPEN_ANKI':
      return handleOpenAnki();
    case 'OPEN_POPUP':
      return handleOpenPopup();
    default:
      return { ok: false, error: `Unknown message type: ${message.type}` };
  }
}

if (api && api.runtime && api.runtime.onMessage) {
  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message, sender)
      .then((result) => sendResponse(result))
      .catch((error) =>
        sendResponse({ ok: false, error: errorMessage(error) }),
      );
    return true;
  });
}
