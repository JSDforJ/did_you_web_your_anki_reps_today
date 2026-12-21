(function () {
  'use strict';

  const Shared = globalThis.AnkiGateShared;
  const api = globalThis.browser ?? globalThis.chrome;
  const usePromiseApi =
    typeof globalThis.browser !== 'undefined' && api === globalThis.browser;
  if (!Shared || !api || !api.storage || !api.storage.local) return;

  const DEFAULT_THRESHOLDS = Object.freeze({
    time: 15,
    press: 10,
    page_load: 5,
  });
  const DEFAULT_REPS = 10;

  const el = (id) => document.getElementById(id);

  const bannerEl = el('banner');
  const ruleCountEl = el('rule-count');
  const ruleListEl = el('rule-list');
  const rulesEmptyEl = el('rules-empty');
  const formHeadingEl = el('form-heading');
  const ruleForm = el('rule-form');
  const ruleIdInput = el('rule-id');
  const scopeSelect = el('rule-scope');
  const triggerSelect = el('rule-trigger');
  const siteField = el('site-field');
  const patternInput = el('rule-pattern');
  const thresholdLabel = el('threshold-label');
  const thresholdInput = el('rule-threshold');
  const repsInput = el('rule-reps');
  const ruleHintEl = el('rule-hint');
  const formErrorEl = el('form-error');
  const submitButton = el('rule-submit');
  const cancelButton = el('rule-cancel');
  const settingsForm = el('settings-form');
  const ankiUrlInput = el('anki-url');
  const ankiKeyInput = el('anki-key');
  const ankiSyncCheckInput = el('anki-sync-before-check');
  const statsEnabledInput = el('stats-enabled');
  const settingsMessageEl = el('settings-message');
  const statsDisabledEl = el('stats-disabled');
  const statsContentEl = el('stats-content');
  const statsSinceEl = el('stats-since');
  const statsGlobalEl = el('stats-global');
  const statsSitesEl = el('stats-sites');
  const statsRulesEl = el('stats-rules');
  const statsClearButton = el('stats-clear');
  const statsMessageEl = el('stats-message');

  let rules = [];
  let settings = Shared.normalizeSettings(null);
  let statistics = Shared.createStatistics(Date.now());
  let editingRuleId = null;
  let pendingDelete = null;
  let pendingClear = null;
  let draftThresholds = { ...DEFAULT_THRESHOLDS };

  function lastRuntimeError() {
    return api.runtime && api.runtime.lastError
      ? api.runtime.lastError
      : null;
  }

  function storageCall(method, argument) {
    if (usePromiseApi) {
      return api.storage.local[method](argument);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        callback(value);
      };

      try {
        const maybePromise = api.storage.local[method](
          argument,
          (result) => {
            const error = lastRuntimeError();
            if (error) finish(reject, new Error(error.message));
            else finish(resolve, result);
          },
        );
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

  async function storageGet(keys) {
    return storageCall('get', keys);
  }

  async function storageSet(values) {
    return storageCall('set', values);
  }

  function sendBackground(message) {
    if (
      usePromiseApi &&
      api.runtime &&
      typeof api.runtime.sendMessage === 'function'
    ) {
      return api.runtime.sendMessage(message).catch(() => null);
    }

    return new Promise((resolve) => {
      if (
        !api.runtime ||
        typeof api.runtime.sendMessage !== 'function'
      ) {
        resolve(null);
        return;
      }

      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      try {
        const maybePromise = api.runtime.sendMessage(
          message,
          (response) => {
            const error = lastRuntimeError();
            finish(error ? null : response);
          },
        );
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(finish, () => finish(null));
        }
      } catch {
        finish(null);
      }
    });
  }

  function makeId() {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return crypto.randomUUID();
    }
    return `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function showBanner(message) {
    bannerEl.textContent = message;
    bannerEl.hidden = false;
  }

  function clearBanner() {
    bannerEl.textContent = '';
    bannerEl.hidden = true;
  }

  function showFormError(message, field) {
    clearFormError();
    formErrorEl.textContent = message;
    formErrorEl.hidden = false;
    if (field && typeof field.focus === 'function') {
      field.setAttribute('aria-invalid', 'true');
      field.focus();
    }
  }

  function clearFormError() {
    formErrorEl.textContent = '';
    formErrorEl.hidden = true;
    for (const field of [patternInput, thresholdInput, repsInput]) {
      field.removeAttribute('aria-invalid');
    }
  }

  function setSettingsMessage(message, isError) {
    settingsMessageEl.hidden = !message;
    settingsMessageEl.textContent = message || '';
    settingsMessageEl.classList.toggle('error', Boolean(isError));
    settingsMessageEl.classList.toggle('success', !isError && Boolean(message));
  }

  function setStatsMessage(message, isError) {
    statsMessageEl.hidden = !message;
    statsMessageEl.textContent = message || '';
    statsMessageEl.classList.toggle('error', Boolean(isError));
    statsMessageEl.classList.toggle('success', !isError && Boolean(message));
  }

  function clearPendingClear() {
    if (!pendingClear) return;
    clearTimeout(pendingClear.timer);
    if (pendingClear.button) {
      pendingClear.button.removeAttribute('data-confirm');
      pendingClear.button.textContent = 'Clear statistics';
    }
    pendingClear = null;
  }

  function statSummaryText(counters) {
    const c = Shared.normalizeStatCounters(counters);
    return [
      `${Shared.formatDuration(c.activeMs)} active`,
      `${c.clicks} clicks`,
      `${c.pageLoads} page loads`,
      `${c.blocks} blocks`,
      `${Shared.formatDuration(c.blockedMs)} blocked`,
      `${c.unlocks} unlocks`,
      `${c.reviews} reviews`,
    ].join(' · ');
  }

  function makeStatMetric(label, value) {
    const metric = document.createElement('div');
    metric.className = 'stat-metric';
    const labelEl = document.createElement('span');
    labelEl.className = 'stat-label';
    labelEl.textContent = label;
    const valueEl = document.createElement('strong');
    valueEl.className = 'stat-value';
    valueEl.textContent = value;
    metric.append(labelEl, valueEl);
    return metric;
  }

  function makeStatItem(titleText, summaryText) {
    const item = document.createElement('div');
    item.className = 'stats-item';
    const title = document.createElement('div');
    title.className = 'stats-item-title';
    title.textContent = titleText;
    const summary = document.createElement('div');
    summary.className = 'stats-item-summary';
    summary.textContent = summaryText;
    item.append(title, summary);
    return item;
  }

  function renderStatistics() {
    const enabled = settings.trackStatistics === true;
    statsDisabledEl.hidden = enabled;
    statsContentEl.hidden = !enabled;
    if (!enabled) return;

    const globalCounters = Shared.normalizeStatCounters(statistics.global);
    statsSinceEl.textContent = `Tracking since ${new Date(
      statistics.since,
    ).toLocaleString()}`;

    statsGlobalEl.textContent = '';
    statsGlobalEl.append(
      makeStatMetric('Active time', Shared.formatDuration(globalCounters.activeMs)),
      makeStatMetric('Clicks', String(globalCounters.clicks)),
      makeStatMetric('Page loads', String(globalCounters.pageLoads)),
      makeStatMetric('Blocks', String(globalCounters.blocks)),
      makeStatMetric(
        'Blocked time',
        Shared.formatDuration(globalCounters.blockedMs),
      ),
      makeStatMetric('Unlocks', String(globalCounters.unlocks)),
      makeStatMetric('Reviews', String(globalCounters.reviews)),
    );

    statsSitesEl.textContent = '';
    const siteEntries = Object.entries(statistics.sites).sort(
      (a, b) =>
        Shared.normalizeStatCounters(b[1]).activeMs -
          Shared.normalizeStatCounters(a[1]).activeMs ||
        a[0].localeCompare(b[0]),
    );
    if (siteEntries.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'No site activity recorded yet.';
      statsSitesEl.appendChild(empty);
    } else {
      for (const [site, counters] of siteEntries) {
        statsSitesEl.appendChild(makeStatItem(site, statSummaryText(counters)));
      }
    }

    statsRulesEl.textContent = '';
    const ruleEntries = Object.entries(statistics.rules).sort((a, b) => {
      const ruleA = rules.find((rule) => rule.id === a[0]);
      const ruleB = rules.find((rule) => rule.id === b[0]);
      const nameA = ruleA ? `${ruleName(ruleA)} ${ruleSummary(ruleA)}` : a[0];
      const nameB = ruleB ? `${ruleName(ruleB)} ${ruleSummary(ruleB)}` : b[0];
      return (
        Shared.normalizeStatCounters(b[1]).activeMs -
          Shared.normalizeStatCounters(a[1]).activeMs ||
        nameA.localeCompare(nameB)
      );
    });
    if (ruleEntries.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = 'No rule activity recorded yet.';
      statsRulesEl.appendChild(empty);
    } else {
      for (const [ruleId, counters] of ruleEntries) {
        const rule = rules.find((candidate) => candidate.id === ruleId);
        const title = rule
          ? `${ruleName(rule)} — ${ruleSummary(rule)}`
          : `Deleted rule (${ruleId})`;
        statsRulesEl.appendChild(
          makeStatItem(title, statSummaryText(counters)),
        );
      }
    }
  }

  async function loadStatistics() {
    const stored = await storageGet([Shared.STORAGE_KEYS.STATISTICS]);
    statistics = Shared.normalizeStatistics(
      stored && stored[Shared.STORAGE_KEYS.STATISTICS],
    );
  }

  async function handleClearStatistics() {
    if (!pendingClear) {
      statsClearButton.setAttribute('data-confirm', 'true');
      statsClearButton.textContent = 'Confirm clear';
      const state = {
        button: statsClearButton,
        timer: null,
      };
      state.timer = setTimeout(() => {
        if (pendingClear === state) {
          pendingClear = null;
          statsClearButton.removeAttribute('data-confirm');
          statsClearButton.textContent = 'Clear statistics';
        }
      }, 3000);
      pendingClear = state;
      return;
    }

    clearPendingClear();
    setStatsMessage('', false);
    const response = await sendBackground({ type: 'CLEAR_STATISTICS' });
    statistics =
      response && response.statistics
        ? Shared.normalizeStatistics(response.statistics)
        : Shared.createStatistics(Date.now());
    setStatsMessage('Statistics cleared.', false);
    renderStatistics();
  }

  function ruleName(rule) {
    return rule.scope === Shared.SCOPES.GLOBAL
      ? 'All browsing'
      : rule.pattern;
  }

  function ruleSummary(rule) {
    const reps = rule.repsRequired;
    return `${Shared.describeTrigger(rule)} · ${reps} review${
      reps === 1 ? '' : 's'
    }`;
  }

  function clearPendingDelete() {
    if (!pendingDelete) return;
    clearTimeout(pendingDelete.timer);
    if (pendingDelete.button) {
      pendingDelete.button.removeAttribute('data-confirm');
      pendingDelete.button.textContent = 'Delete';
    }
    pendingDelete = null;
  }

  function renderRules() {
    clearPendingDelete();
    ruleListEl.textContent = '';
    const count = rules.length;
    ruleCountEl.textContent = `${count} rule${count === 1 ? '' : 's'}`;
    rulesEmptyEl.hidden = count > 0;

    for (const rule of rules) {
      const card = document.createElement('div');
      card.className = 'rule-card';

      const main = document.createElement('div');
      main.className = 'rule-main';

      const title = document.createElement('div');
      title.className = 'rule-title';

      const tag = document.createElement('span');
      tag.className = `rule-tag${
        rule.scope === Shared.SCOPES.GLOBAL ? ' global' : ''
      }`;
      tag.textContent =
        rule.scope === Shared.SCOPES.GLOBAL ? 'Global' : 'Site';

      const name = document.createElement('span');
      name.className = 'rule-name';
      name.textContent = ruleName(rule);

      title.append(tag, name);

      const summary = document.createElement('div');
      summary.className = 'rule-summary';
      summary.textContent = ruleSummary(rule);

      main.append(title, summary);

      const actions = document.createElement('div');
      actions.className = 'rule-actions';

      const switchLabel = document.createElement('label');
      switchLabel.className = 'switch';
      switchLabel.title = 'Enable or disable rule';

      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = rule.enabled !== false;
      toggle.setAttribute('role', 'switch');
      toggle.setAttribute(
        'aria-label',
        `${rule.enabled !== false ? 'Disable' : 'Enable'} rule for ${ruleName(
          rule,
        )}`,
      );
      toggle.addEventListener('change', () => {
        void toggleRule(rule.id, toggle.checked, toggle);
      });

      const track = document.createElement('span');
      track.className = 'switch-track';
      switchLabel.append(toggle, track);

      const editButton = document.createElement('button');
      editButton.type = 'button';
      editButton.className = 'button button-ghost button-small';
      editButton.textContent = 'Edit';
      editButton.addEventListener('click', () => startEdit(rule.id));

      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.className =
        'button button-ghost button-small button-danger-ghost';
      deleteButton.textContent = 'Delete';
      deleteButton.addEventListener('click', () => {
        handleDeleteClick(rule, deleteButton);
      });

      actions.append(switchLabel, editButton, deleteButton);
      card.append(main, actions);
      ruleListEl.appendChild(card);
    }
  }

  async function saveRules() {
    await storageSet({
      [Shared.STORAGE_KEYS.RULES]: rules.map((rule) => ({ ...rule })),
    });
  }

  async function resetRuleState(ruleId) {
    await sendBackground({ type: 'RESET_RULE_STATE', ruleId });
  }

  async function toggleRule(ruleId, enabled, toggle) {
    const rule = rules.find((candidate) => candidate.id === ruleId);
    if (!rule) return;
    const previous = rule.enabled !== false;
    rule.enabled = enabled;
    if (toggle) toggle.disabled = true;

    try {
      await saveRules();
    } catch {
      rule.enabled = previous;
      showBanner('Could not save the rule. Please try again.');
      renderRules();
      return;
    }

    if (!enabled) await resetRuleState(ruleId);
    clearBanner();
    renderRules();
  }

  async function deleteRule(ruleId) {
    const previousRules = rules;
    rules = rules.filter((rule) => rule.id !== ruleId);

    try {
      await saveRules();
    } catch {
      rules = previousRules;
      showBanner('Could not delete the rule. Please try again.');
      renderRules();
      return;
    }

    await resetRuleState(ruleId);
    if (editingRuleId === ruleId) resetForm();
    clearBanner();
    renderRules();
  }

  function handleDeleteClick(rule, button) {
    if (pendingDelete && pendingDelete.id === rule.id) {
      clearPendingDelete();
      void deleteRule(rule.id);
      return;
    }

    clearPendingDelete();
    button.setAttribute('data-confirm', 'true');
    button.textContent = 'Confirm delete';

    const state = {
      id: rule.id,
      button,
      timer: null,
    };
    state.timer = setTimeout(() => {
      if (pendingDelete === state) {
        pendingDelete = null;
        button.removeAttribute('data-confirm');
        button.textContent = 'Delete';
      }
    }, 3000);
    pendingDelete = state;
  }

  function configureThreshold(trigger) {
    const isTime = trigger === Shared.TRIGGERS.TIME;
    thresholdLabel.textContent = isTime
      ? 'Every (minutes)'
      : trigger === Shared.TRIGGERS.PRESS
        ? 'Every (clicks)'
        : 'Every (page loads)';
    thresholdInput.min = isTime ? '0.5' : '1';
    thresholdInput.step = isTime ? '0.5' : '1';
    thresholdInput.inputMode = isTime ? 'decimal' : 'numeric';
    thresholdInput.dataset.trigger = trigger;
  }

  function syncScopeVisibility() {
    const isGlobal = scopeSelect.value === Shared.SCOPES.GLOBAL;
    siteField.hidden = isGlobal;
    patternInput.disabled = isGlobal;
  }

  function updateRuleHint() {
    const scope = scopeSelect.value;
    const trigger = triggerSelect.value;

    const scopeText =
      scope === Shared.SCOPES.GLOBAL
        ? 'Global rules share one budget across all websites.'
        : 'Site rules only run on this site and its subdomains.';

    let triggerText;
    if (trigger === Shared.TRIGGERS.TIME) {
      triggerText =
        scope === Shared.SCOPES.GLOBAL
          ? 'Time is one shared total: 3 minutes on one site plus 2 on another uses 5 minutes.'
          : 'Time counts active browsing on visible, focused tabs.';
    } else if (trigger === Shared.TRIGGERS.PRESS) {
      triggerText =
        'Clicks count mouse clicks and touch taps only; keyboard presses are ignored.';
    } else {
      triggerText =
        'Page loads count document loads and in-site route changes, including single-page apps like YouTube.';
    }

    ruleHintEl.textContent = `${scopeText} ${triggerText}`;
  }

  function resetForm() {
    editingRuleId = null;
    ruleIdInput.value = '';
    scopeSelect.value = Shared.SCOPES.SITE;
    triggerSelect.value = Shared.TRIGGERS.TIME;
    patternInput.value = '';
    repsInput.value = String(DEFAULT_REPS);
    draftThresholds = { ...DEFAULT_THRESHOLDS };
    thresholdInput.value = String(DEFAULT_THRESHOLDS.time);

    configureThreshold(Shared.TRIGGERS.TIME);
    syncScopeVisibility();
    updateRuleHint();

    formHeadingEl.textContent = 'Add a rule';
    submitButton.textContent = 'Add rule';
    cancelButton.hidden = true;
    clearFormError();
  }

  function startEdit(ruleId) {
    const rule = rules.find((candidate) => candidate.id === ruleId);
    if (!rule) return;
    clearPendingDelete();

    editingRuleId = rule.id;
    ruleIdInput.value = rule.id;
    scopeSelect.value = rule.scope;
    triggerSelect.value = rule.trigger;
    patternInput.value = rule.scope === Shared.SCOPES.SITE ? rule.pattern : '';
    repsInput.value = String(rule.repsRequired);

    draftThresholds = { ...DEFAULT_THRESHOLDS };
    draftThresholds[rule.trigger] =
      rule.trigger === Shared.TRIGGERS.TIME
        ? rule.intervalMinutes
        : rule.triggerCount;
    thresholdInput.value = String(draftThresholds[rule.trigger]);

    configureThreshold(rule.trigger);
    syncScopeVisibility();
    updateRuleHint();

    formHeadingEl.textContent = 'Edit rule';
    submitButton.textContent = 'Save changes';
    cancelButton.hidden = false;
    clearFormError();

    if (ruleForm && typeof ruleForm.scrollIntoView === 'function') {
      ruleForm.scrollIntoView({ block: 'nearest' });
    }
  }

  async function handleRuleSubmit(event) {
    event.preventDefault();
    clearFormError();

    const scope =
      scopeSelect.value === Shared.SCOPES.GLOBAL
        ? Shared.SCOPES.GLOBAL
        : Shared.SCOPES.SITE;
    const trigger = Shared.normalizeTrigger(triggerSelect.value);

    let pattern = '';
    if (scope === Shared.SCOPES.SITE) {
      pattern = Shared.normalizeSitePattern(patternInput.value);
      if (!pattern) {
        showFormError(
          'Enter a valid site address like example.com.',
          patternInput,
        );
        return;
      }
    }

    let intervalMinutes = 0;
    let triggerCount = 1;
    const rawThreshold = Number(thresholdInput.value);

    if (trigger === Shared.TRIGGERS.TIME) {
      if (!Number.isFinite(rawThreshold) || rawThreshold < 0.5) {
        showFormError(
          'The interval must be at least 0.5 minutes.',
          thresholdInput,
        );
        return;
      }
      intervalMinutes = rawThreshold;
    } else {
      if (!Number.isInteger(rawThreshold) || rawThreshold < 1) {
        showFormError(
          'The trigger count must be a whole number of at least 1.',
          thresholdInput,
        );
        return;
      }
      triggerCount = rawThreshold;
    }

    const repsRequired = Number(repsInput.value);
    if (!Number.isInteger(repsRequired) || repsRequired < 1) {
      showFormError(
        'Reviews required must be a whole number of at least 1.',
        repsInput,
      );
      return;
    }

    const normalized = Shared.normalizeRule({
      id: editingRuleId || 'pending',
      scope,
      pattern,
      trigger,
      intervalMinutes,
      triggerCount,
      repsRequired,
      enabled: true,
    });
    if (!normalized) {
      showFormError('Please check the rule details and try again.');
      return;
    }

    const existing = editingRuleId
      ? rules.find((candidate) => candidate.id === editingRuleId)
      : null;

    const duplicate = rules.some(
      (candidate) =>
        candidate.id !== (existing ? existing.id : '') &&
        candidate.scope === normalized.scope &&
        candidate.pattern === normalized.pattern &&
        candidate.trigger === normalized.trigger,
    );
    if (duplicate) {
      showFormError(
        'A rule with that scope, site, and trigger already exists.',
      );
      return;
    }

    const resetNeeded = Boolean(
      existing &&
        (existing.scope !== normalized.scope ||
          existing.pattern !== normalized.pattern ||
          existing.trigger !== normalized.trigger),
    );

    const savedRule = {
      id: existing ? existing.id : makeId(),
      scope: normalized.scope,
      pattern: normalized.pattern,
      trigger: normalized.trigger,
      intervalMinutes: normalized.intervalMinutes,
      triggerCount: normalized.triggerCount,
      repsRequired: normalized.repsRequired,
      enabled: existing ? existing.enabled !== false : true,
    };

    const previousRules = rules;
    rules = existing
      ? rules.map((candidate) =>
          candidate.id === existing.id ? savedRule : candidate,
        )
      : [...rules, savedRule];

    try {
      await saveRules();
    } catch {
      rules = previousRules;
      showFormError('Could not save the rule. Please try again.');
      return;
    }

    const savedId = savedRule.id;
    resetForm();
    renderRules();
    clearBanner();
    if (resetNeeded) await resetRuleState(savedId);
  }

  async function loadRules() {
    const stored = await storageGet([Shared.STORAGE_KEYS.RULES]);
    const raw = stored && stored[Shared.STORAGE_KEYS.RULES];
    rules = Array.isArray(raw)
      ? raw.map(Shared.normalizeRule).filter(Boolean)
      : [];
  }

  async function loadSettings() {
    const stored = await storageGet([Shared.STORAGE_KEYS.SETTINGS]);
    settings = Shared.normalizeSettings(
      stored && stored[Shared.STORAGE_KEYS.SETTINGS],
    );
    ankiUrlInput.value = settings.ankiConnectUrl;
    ankiKeyInput.value = settings.apiKey;
    ankiSyncCheckInput.checked = settings.syncBeforeAndAfter;
    statsEnabledInput.checked = settings.trackStatistics;
  }

  async function handleSettingsSubmit(event) {
    event.preventDefault();
    setSettingsMessage('', false);

    const rawUrl = ankiUrlInput.value.trim();
    if (!Shared.isValidAnkiUrl(rawUrl)) {
      setSettingsMessage(
        'Enter a local AnkiConnect URL like http://127.0.0.1:8765/.',
        true,
      );
      if (typeof ankiUrlInput.focus === 'function') ankiUrlInput.focus();
      return;
    }

    const nextSettings = Shared.normalizeSettings({
      ankiConnectUrl: rawUrl,
      apiKey: ankiKeyInput.value,
      syncBeforeAndAfter: ankiSyncCheckInput.checked,
      trackStatistics: statsEnabledInput.checked,
    });

    try {
      await storageSet({
        [Shared.STORAGE_KEYS.SETTINGS]: nextSettings,
      });
    } catch {
      setSettingsMessage('Could not save settings. Please try again.', true);
      return;
    }

    settings = nextSettings;
    ankiUrlInput.value = settings.ankiConnectUrl;
    ankiKeyInput.value = settings.apiKey;
    ankiSyncCheckInput.checked = settings.syncBeforeAndAfter;
    statsEnabledInput.checked = settings.trackStatistics;
    setSettingsMessage('Settings saved.', false);
    renderStatistics();
  }

  function wireEvents() {
    scopeSelect.addEventListener('change', () => {
      syncScopeVisibility();
      updateRuleHint();
      clearFormError();
    });

    triggerSelect.addEventListener('change', () => {
      const previousTrigger = thresholdInput.dataset.trigger || 'time';
      const currentValue = Number(thresholdInput.value);
      if (Number.isFinite(currentValue) && currentValue > 0) {
        draftThresholds[previousTrigger] = currentValue;
      }

      const nextTrigger = Shared.normalizeTrigger(triggerSelect.value);
      configureThreshold(nextTrigger);
      thresholdInput.value = String(
        draftThresholds[nextTrigger] || DEFAULT_THRESHOLDS[nextTrigger],
      );
      updateRuleHint();
      clearFormError();
    });

    thresholdInput.addEventListener('input', () => {
      const trigger = Shared.normalizeTrigger(triggerSelect.value);
      const value = Number(thresholdInput.value);
      if (Number.isFinite(value) && value > 0) {
        draftThresholds[trigger] = value;
      }
      thresholdInput.removeAttribute('aria-invalid');
    });

    patternInput.addEventListener('input', () => {
      patternInput.removeAttribute('aria-invalid');
    });

    repsInput.addEventListener('input', () => {
      repsInput.removeAttribute('aria-invalid');
    });

    ruleForm.addEventListener('submit', (event) => {
      void handleRuleSubmit(event);
    });

    cancelButton.addEventListener('click', () => {
      resetForm();
    });

    settingsForm.addEventListener('submit', (event) => {
      void handleSettingsSubmit(event);
    });

    ankiUrlInput.addEventListener('input', () => {
      setSettingsMessage('', false);
    });

    ankiKeyInput.addEventListener('input', () => {
      setSettingsMessage('', false);
    });

    ankiSyncCheckInput.addEventListener('change', () => {
      setSettingsMessage('', false);
    });

    statsEnabledInput.addEventListener('change', () => {
      setSettingsMessage('', false);
    });

    statsClearButton.addEventListener('click', () => {
      void handleClearStatistics();
    });
  }

  function wireStorageChanges() {
    if (
      !api.storage ||
      !api.storage.onChanged ||
      typeof api.storage.onChanged.addListener !== 'function'
    ) {
      return;
    }

    api.storage.onChanged.addListener((changes, areaName) => {
      if (areaName && areaName !== 'local') return;
      if (changes[Shared.STORAGE_KEYS.STATISTICS]) {
        statistics = Shared.normalizeStatistics(
          changes[Shared.STORAGE_KEYS.STATISTICS].newValue,
        );
        renderStatistics();
      }
    });
  }

  async function init() {
    wireEvents();
    wireStorageChanges();
    resetForm();

    try {
      await loadRules();
    } catch {
      showBanner('Could not load saved rules.');
    }

    try {
      await loadSettings();
    } catch {
      showBanner('Could not load AnkiConnect settings.');
    }

    try {
      await loadStatistics();
    } catch {
      showBanner('Could not load statistics.');
    }

    renderRules();
    renderStatistics();
  }

  void init();
})();
