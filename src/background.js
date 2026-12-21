if (typeof importScripts === 'function') {
  importScripts('shared.js');
}

const Shared = globalThis.AnkiGateShared;
const api = globalThis.browser ?? globalThis.chrome;
const storageArea = api.storage.local;
const COMPANION_URL = 'http://127.0.0.1:8766/show';
const COMPANION_TIMEOUT_MS = 800;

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

  return withStateLock(async () => {
    const rules = Shared.findMatchingRules(await getRules(), host);
    if (rules.length === 0) return emptyResult();

    const stateMap = await getStateMap();
    const extras = new Map();
    const newlyBlocked = [];
    let dirty = false;

    for (const rule of rules) {
      const state = Shared.normalizeRuleState(stateMap[rule.id]);
      stateMap[rule.id] = state;
      if (state.blocked) continue;

      let triggered = false;

      if (
        rule.trigger === Shared.TRIGGERS.TIME &&
        message.type === 'TICK' &&
        elapsedMs > 0
      ) {
        state.accumulatedMs += elapsedMs;
        dirty = true;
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
        if (state.eventCount >= Shared.ruleTriggerCount(rule)) {
          triggered = true;
        }
      } else if (
        rule.trigger === Shared.TRIGGERS.PAGE_LOAD &&
        message.type === 'PAGE_LOAD'
      ) {
        state.eventCount += 1;
        dirty = true;
        if (state.eventCount >= Shared.ruleTriggerCount(rule)) {
          triggered = true;
        }
      }

      if (triggered) newlyBlocked.push({ rule, state });
    }

    if (newlyBlocked.length > 0) {
      let baselineReps = null;
      let ankiError = null;
      try {
        baselineReps = await getTodayCount(await getSettings());
      } catch (error) {
        ankiError = errorMessage(error);
      }

      for (const { rule, state } of newlyBlocked) {
        state.blocked = true;
        state.blockedAt = now;
        state.baselineReps = baselineReps;
        extras.set(rule.id, {
          todayReps: baselineReps,
          repsDone: baselineReps === null ? null : 0,
          repsRemaining:
            baselineReps === null ? null : rule.repsRequired,
          ankiError,
        });
      }
      dirty = true;
    }

    if (dirty) await saveStateMap(stateMap);
    return resultFor(rules, stateMap, extras);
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
      let todayReps = null;
      let ankiError = null;

      try {
        todayReps = await getTodayCount(await getSettings());
      } catch (error) {
        ankiError = errorMessage(error);
      }

      if (ankiError === null) {
        if (state.baselineReps === null) {
          state.baselineReps = todayReps;
          dirty = true;
        }

        const repsDone = Math.max(0, todayReps - state.baselineReps);
        if (repsDone >= target.repsRequired) {
          const fresh = Shared.createRuleState();
          fresh.unlockedAt = now;
          stateMap[target.id] = fresh;
          dirty = true;
          unlocked = true;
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
          todayReps: null,
          repsDone: null,
          repsRemaining: null,
          ankiError,
        });
      }
    }

    if (dirty) await saveStateMap(stateMap);
    const result = resultFor(rules, stateMap, extras);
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
      delete stateMap[ruleId];
      await saveStateMap(stateMap);
    }
    return { ok: true };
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
