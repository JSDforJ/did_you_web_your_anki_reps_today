(function () {
  'use strict';

  const Shared = globalThis.AnkiGateShared;
  const api = globalThis.browser ?? globalThis.chrome;
  const usePromiseApi =
    typeof globalThis.browser !== 'undefined' && api === globalThis.browser;
  if (!Shared || !api || !api.runtime) return;

  const host = window.location.hostname;

  let initialized = false;
  let activeRules = [];
  let blockedStatus = null;
  let tickTimer = null;
  let pollTimer = null;
  let pollInFlight = false;
  let pollQueued = false;
  let tickInFlight = false;
  let lastTickAt = 0;
  let pressCount = 0;
  let pressFlushTimer = null;
  let toastTimer = null;
  let urlCheckTimer = null;
  let lastPageUrl = window.location.href;
  let pageLoadInFlight = false;
  let pendingPageLoads = 0;

  let overlay = null;
  let leadEl = null;
  let siteEl = null;
  let progressCountEl = null;
  let progressFillEl = null;
  let hintEl = null;
  let todayEl = null;
  let errorEl = null;
  let ruleNoteEl = null;
  let checkButton = null;
  let settingsButton = null;

  function sendMessage(message) {
    if (!api.runtime || typeof api.runtime.sendMessage !== 'function') {
      return Promise.resolve(null);
    }

    if (usePromiseApi) {
      return api.runtime.sendMessage(message);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        callback(value);
      };

      try {
        const maybePromise = api.runtime.sendMessage(message, (response) => {
          const runtimeError = api.runtime.lastError;
          if (runtimeError) {
            finish(reject, new Error(runtimeError.message));
          } else {
            finish(resolve, response);
          }
        });

        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            (value) => finish(resolve, value),
            (error) => finish(reject, error),
          );
        }
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  function isMediaElement(element) {
    return (
      element &&
      typeof element === 'object' &&
      typeof element.pause === 'function' &&
      (element.tagName === 'VIDEO' || element.tagName === 'AUDIO')
    );
  }

  function pauseMediaElement(element) {
    if (!isMediaElement(element)) return;
    try {
      element.pause();
    } catch {
      // Ignore media elements that cannot be paused.
    }
  }

  function pauseAllMedia() {
    for (const element of document.querySelectorAll('video, audio')) {
      pauseMediaElement(element);
    }
  }

  function handleMediaPlay(event) {
    if (!blockedStatus) return;

    if (isMediaElement(event.target)) {
      pauseMediaElement(event.target);
      return;
    }

    if (typeof event.composedPath === 'function') {
      for (const node of event.composedPath()) {
        if (isMediaElement(node)) {
          pauseMediaElement(node);
          return;
        }
      }
    }
  }

  function buildOverlay() {
    if (overlay) return;

    overlay = document.createElement('div');
    overlay.id = 'anki-gate-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'anki-gate-title');

    const card = document.createElement('div');
    card.className = 'anki-gate-card';

    const badge = document.createElement('div');
    badge.className = 'anki-gate-badge';
    badge.textContent = 'Anki Gate';

    const title = document.createElement('h1');
    title.id = 'anki-gate-title';
    title.className = 'anki-gate-title';
    title.textContent = 'Anki check required';

    leadEl = document.createElement('p');
    leadEl.className = 'anki-gate-lead';

    siteEl = document.createElement('span');
    siteEl.className = 'anki-gate-site';

    const progressHead = document.createElement('div');
    progressHead.className = 'anki-gate-progress-head';

    const progressLabel = document.createElement('span');
    progressLabel.className = 'anki-gate-progress-label';
    progressLabel.textContent = 'Anki reviews needed';

    progressCountEl = document.createElement('span');
    progressCountEl.className = 'anki-gate-progress-count';

    progressHead.append(progressLabel, progressCountEl);

    const progressBar = document.createElement('div');
    progressBar.className = 'anki-gate-progress-bar';

    progressFillEl = document.createElement('div');
    progressFillEl.className = 'anki-gate-progress-fill';
    progressBar.appendChild(progressFillEl);

    hintEl = document.createElement('p');
    hintEl.className = 'anki-gate-hint';

    todayEl = document.createElement('p');
    todayEl.className = 'anki-gate-today';

    errorEl = document.createElement('p');
    errorEl.className = 'anki-gate-error';
    errorEl.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'anki-gate-actions';

    const openAnki = document.createElement('button');
    openAnki.type = 'button';
    openAnki.className = 'anki-gate-button anki-gate-button-primary';
    openAnki.textContent = 'Open Anki';
    openAnki.addEventListener('click', async () => {
      openAnki.disabled = true;
      try {
        const response = await sendMessage({ type: 'OPEN_ANKI' });
        if (response && response.ok === false) {
          showToast(response.error || 'Could not open Anki.');
        }
      } catch {
        showToast('Could not open Anki.');
      } finally {
        openAnki.disabled = false;
      }
    });

    checkButton = document.createElement('button');
    checkButton.type = 'button';
    checkButton.className = 'anki-gate-button anki-gate-button-secondary';
    checkButton.textContent = 'Check reviews';
    checkButton.addEventListener('click', async () => {
      if (!blockedStatus) return;
      checkButton.disabled = true;
      await pollOnce();
      checkButton.disabled = false;
    });

    settingsButton = document.createElement('button');
    settingsButton.type = 'button';
    settingsButton.className = 'anki-gate-button anki-gate-button-secondary';
    settingsButton.textContent = 'Settings';
    settingsButton.addEventListener('click', async () => {
      try {
        const response = await sendMessage({ type: 'OPEN_POPUP' });
        if (response && response.ok === false) {
          showToast(response.error || 'Could not open settings.');
        }
      } catch {
        showToast('Could not open settings.');
      }
    });

    actions.append(openAnki, checkButton, settingsButton);

    ruleNoteEl = document.createElement('p');
    ruleNoteEl.className = 'anki-gate-rule';

    card.append(
      badge,
      title,
      leadEl,
      progressHead,
      progressBar,
      hintEl,
      todayEl,
      errorEl,
      actions,
      ruleNoteEl,
    );
    overlay.appendChild(card);
  }

  function updateOverlayFields(status) {
    if (!overlay) return;

    if (status.scope === Shared.SCOPES.GLOBAL) {
      leadEl.textContent = 'You have reached your global browsing limit.';
    } else {
      leadEl.textContent = 'You have reached your limit on ';
      siteEl.textContent = status.pattern;
      leadEl.appendChild(siteEl);
      leadEl.appendChild(document.createTextNode('.'));
    }

    const repsRequired = Math.max(1, Number(status.repsRequired) || 1);
    const repsDone =
      status.repsDone === null || status.repsDone === undefined
        ? null
        : Math.max(0, Number(status.repsDone) || 0);
    const repsRemaining =
      status.repsRemaining === null || status.repsRemaining === undefined
        ? repsDone === null
          ? repsRequired
          : Math.max(0, repsRequired - repsDone)
        : Math.max(0, Number(status.repsRemaining) || 0);

    progressCountEl.textContent =
      repsDone === null
        ? `? / ${repsRequired}`
        : `${repsDone} / ${repsRequired}`;
    progressFillEl.style.width = `${
      repsDone === null
        ? 0
        : Math.min(100, Math.round((repsDone / repsRequired) * 100))
    }%`;

    if (repsRemaining > 0) {
      hintEl.textContent = `Complete ${repsRemaining} more Anki review${
        repsRemaining === 1 ? '' : 's'
      } to keep browsing.`;
    } else {
      hintEl.textContent = 'Reviews complete — unlocking browsing now.';
    }

    if (status.todayReps !== null && status.todayReps !== undefined) {
      todayEl.textContent = `Anki reviews today: ${status.todayReps}`;
    } else if (!status.ankiError) {
      todayEl.textContent = 'Checking AnkiConnect…';
    } else {
      todayEl.textContent = '';
    }

    if (status.ankiError) {
      errorEl.hidden = false;
      errorEl.textContent = `AnkiConnect error: ${status.ankiError}. Open Anki with the AnkiConnect add-on enabled, then click Check reviews.`;
    } else {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }

    if (status.rule) {
      const scopeText = Shared.describeScope(status.rule);
      const triggerText = Shared.describeTrigger(status.rule);
      ruleNoteEl.textContent = `Rule: ${triggerText} · ${scopeText} · ${repsRequired} review${
        repsRequired === 1 ? '' : 's'
      }`;
    } else {
      ruleNoteEl.textContent = '';
    }
  }

  function showOverlay(status) {
    buildOverlay();
    updateOverlayFields(status);

    if (!overlay.parentNode) {
      const root = document.documentElement || document.body;
      if (!root) {
        document.addEventListener(
          'DOMContentLoaded',
          () => {
            if (blockedStatus) showOverlay(blockedStatus);
          },
          { once: true },
        );
        return;
      }
      root.appendChild(overlay);
      if (document.documentElement) {
        document.documentElement.classList.add('anki-gate-locked');
      }
    }
  }

  function hideOverlay() {
    if (overlay && overlay.parentNode) {
      overlay.parentNode.removeChild(overlay);
    }
    if (document.documentElement) {
      document.documentElement.classList.remove('anki-gate-locked');
    }
  }

  function showToast(message) {
    const root = document.documentElement || document.body;
    if (!root) return;

    const existing = document.querySelector('.anki-gate-toast');
    if (existing) existing.remove();
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }

    const toast = document.createElement('div');
    toast.className = 'anki-gate-toast';
    toast.textContent = message;
    root.appendChild(toast);

    toastTimer = setTimeout(() => {
      toast.remove();
      toastTimer = null;
    }, 3500);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function pollOnce() {
    if (!blockedStatus) {
      pollQueued = false;
      return;
    }
    if (pollInFlight) {
      pollQueued = true;
      return;
    }
    pollInFlight = true;
    const ruleId = blockedStatus.id;

    try {
      const response = await sendMessage({
        type: 'CHECK_UNLOCK',
        host,
        ruleId,
      });
      if (blockedStatus && blockedStatus.id === ruleId && response) {
        applyResponse(response, { unlockedToast: true });
      }
    } catch {
      // Keep the overlay and try again on the next poll.
    } finally {
      pollInFlight = false;
      if (pollQueued) {
        pollQueued = false;
        if (blockedStatus) void pollOnce();
      }
    }
  }

  function ensurePolling() {
    if (!blockedStatus) {
      stopPolling();
      return;
    }
    if (pollTimer) return;

    pollTimer = setInterval(() => {
      void pollOnce();
    }, Shared.TIMINGS.POLL_MS);

    if (blockedStatus.todayReps === null || blockedStatus.ankiError) {
      void pollOnce();
    }
  }

  function hasActiveTimeRules() {
    return activeRules.some(
      (status) =>
        status.trigger === Shared.TRIGGERS.TIME && status.blocked !== true,
    );
  }

  function hasActivePageLoadRules() {
    return activeRules.some(
      (status) =>
        status.trigger === Shared.TRIGGERS.PAGE_LOAD && status.blocked !== true,
    );
  }

  async function sendPageLoad() {
    if (pageLoadInFlight) {
      pendingPageLoads += 1;
      return;
    }

    pageLoadInFlight = true;
    try {
      const response = await sendMessage({ type: 'PAGE_LOAD', host });
      if (response) applyResponse(response);
    } catch {
      // Ignore transient messaging errors.
    } finally {
      pageLoadInFlight = false;
      if (pendingPageLoads > 0) {
        pendingPageLoads -= 1;
        void sendPageLoad();
      }
    }
  }

  function checkPageNavigation() {
    if (!initialized || blockedStatus || !hasActivePageLoadRules()) return;

    const currentUrl = window.location.href;
    if (currentUrl === lastPageUrl) return;
    lastPageUrl = currentUrl;
    void sendPageLoad();
  }

  function stopUrlWatcher() {
    if (urlCheckTimer) {
      clearInterval(urlCheckTimer);
      urlCheckTimer = null;
    }
  }

  function startUrlWatcher() {
    if (urlCheckTimer) return;
    lastPageUrl = window.location.href;
    urlCheckTimer = setInterval(() => {
      checkPageNavigation();
    }, Shared.TIMINGS.URL_CHECK_MS);
  }

  function stopTickLoop() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function startTickLoop() {
    if (tickTimer) return;
    lastTickAt = Date.now();
    tickTimer = setInterval(() => {
      void tickOnce();
    }, Shared.TIMINGS.TICK_MS);
  }

  function updateTimers() {
    if (!blockedStatus && hasActiveTimeRules()) {
      startTickLoop();
    } else {
      stopTickLoop();
    }

    if (!blockedStatus && hasActivePageLoadRules()) {
      startUrlWatcher();
    } else {
      stopUrlWatcher();
    }
  }

  async function tickOnce() {
    if (blockedStatus || !hasActiveTimeRules() || tickInFlight) return;

    const now = Date.now();
    const elapsed = Math.max(0, now - (lastTickAt || now));
    const focused =
      typeof document.hasFocus === 'function' ? document.hasFocus() : true;

    if (document.visibilityState === 'hidden' || !focused) {
      lastTickAt = now;
      return;
    }

    lastTickAt = now;
    if (elapsed <= 0) return;

    tickInFlight = true;
    try {
      const response = await sendMessage({
        type: 'TICK',
        host,
        elapsedMs: elapsed,
      });
      if (response) applyResponse(response);
    } catch {
      // Ignore transient messaging errors; the next tick will retry.
    } finally {
      tickInFlight = false;
    }
  }

  function applyResponse(response, options) {
    if (!response || response.ok === false || !Array.isArray(response.rules)) {
      return;
    }

    const wasBlocked = blockedStatus;
    activeRules = response.rules.filter(
      (status) => status && status.rule && typeof status.rule === 'object',
    );
    const nextBlocked = activeRules.find((status) => status.blocked) || null;

    if (nextBlocked) {
      blockedStatus = nextBlocked;
      showOverlay(nextBlocked);
      pauseAllMedia();
      ensurePolling();
    } else {
      blockedStatus = null;
      hideOverlay();
      stopPolling();
      if (options && options.unlockedToast && wasBlocked) {
        showToast('Anki reviews verified — browsing unlocked.');
      }
    }

    updateTimers();
  }

  function flushPresses() {
    if (pressFlushTimer) {
      clearTimeout(pressFlushTimer);
      pressFlushTimer = null;
    }
    const count = pressCount;
    pressCount = 0;
    if (!initialized || count <= 0) return;

    sendMessage({ type: 'PRESS', host, count })
      .then((response) => {
        if (response) applyResponse(response);
      })
      .catch(() => {
        // Ignore transient messaging errors.
      });
  }

  function handlePointerDown(event) {
    if (!initialized || blockedStatus) return;
    if (event.target && overlay && overlay.contains(event.target)) return;

    if (!Shared.isCountablePointerEvent(event)) return;

    const hasPressRule = activeRules.some(
      (status) =>
        status.trigger === Shared.TRIGGERS.PRESS && status.blocked !== true,
    );
    if (!hasPressRule) return;

    pressCount += 1;
    if (!pressFlushTimer) {
      pressFlushTimer = setTimeout(flushPresses, Shared.TIMINGS.PRESS_FLUSH_MS);
    }
  }

  async function refreshStatus() {
    try {
      const response = await sendMessage({ type: 'GET_STATUS', host });
      if (response) applyResponse(response);
    } catch {
      // Ignore transient messaging errors.
    }
  }

  async function initialize() {
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('focus', () => {
      lastTickAt = Date.now();
    });
    window.addEventListener('blur', () => {
      lastTickAt = Date.now();
    });
    window.addEventListener('pagehide', flushPresses);
    document.addEventListener('play', handleMediaPlay, true);
    document.addEventListener('playing', handleMediaPlay, true);
    window.addEventListener('popstate', checkPageNavigation);
    window.addEventListener('hashchange', checkPageNavigation);
    document.addEventListener('visibilitychange', () => {
      lastTickAt = Date.now();
      if (document.visibilityState === 'hidden') flushPresses();
    });

    if (api.storage && api.storage.onChanged) {
      api.storage.onChanged.addListener((changes, areaName) => {
        if (
          areaName === 'local' &&
          changes &&
          changes[Shared.STORAGE_KEYS.RULES]
        ) {
          void refreshStatus();
        }
      });
    }

    if (api.runtime.onMessage) {
      api.runtime.onMessage.addListener((message) => {
        if (message && message.type === 'REVIEWS_UPDATED') {
          void pollOnce();
        }
      });
    }

    let response = null;
    try {
      response = await sendMessage({ type: 'GET_STATUS', host });
    } catch {
      response = null;
    }

    if (response) applyResponse(response);
    initialized = true;

    if (hasActivePageLoadRules()) {
      await sendPageLoad();
    }
  }

  void initialize();
})();
