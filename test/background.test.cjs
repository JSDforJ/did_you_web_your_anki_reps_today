const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const sharedSource = fs.readFileSync(path.join(root, 'src/shared.js'), 'utf8');
const backgroundSource = fs.readFileSync(
  path.join(root, 'src/background.js'),
  'utf8',
);

function createHarness(options = {}) {
  const store = {
    rules: options.rules ? JSON.parse(JSON.stringify(options.rules)) : [],
    runtimeState: options.runtimeState
      ? JSON.parse(JSON.stringify(options.runtimeState))
      : {},
    settings: options.settings
      ? JSON.parse(JSON.stringify(options.settings))
      : {
          ankiConnectUrl: 'http://127.0.0.1:8765/',
          apiKey: '',
        },
  };

  let listener = null;
  let ankiCount = options.ankiCount ?? 0;
  let ankiAvailable = options.ankiAvailable ?? 1000;
  let ankiError = null;
  let companionAvailable = options.companionAvailable ?? false;
  let companionCalls = 0;
  let companionWaitCalls = 0;
  const companionProgressCalls = [];
  const companionWaiters = [];
  let openPopupCalls = 0;
  let windowCreateCalls = 0;
  const tabUpdateCalls = [];
  const tabQueryCalls = [];
  const tabMessageCalls = [];
  const windowUpdateCalls = [];
  const fetchCalls = [];

  const context = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    URL,
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            if (typeof keys === 'string') return { [keys]: store[keys] };
            if (Array.isArray(keys)) {
              return Object.fromEntries(keys.map((key) => [key, store[key]]));
            }
            if (keys && typeof keys === 'object') {
              return Object.fromEntries(
                Object.entries(keys).map(([key, fallback]) => [
                  key,
                  store[key] === undefined ? fallback : store[key],
                ]),
              );
            }
            return { ...store };
          },
          set: async (values) => {
            Object.assign(store, values);
          },
        },
      },
      runtime: {
        onMessage: {
          addListener: (callback) => {
            listener = callback;
          },
        },
        getURL: (file) => `chrome-extension://test/${file}`,
      },
      action: {
        openPopup: async () => {
          openPopupCalls += 1;
        },
      },
      tabs: {
        query: async (queryInfo) => {
          tabQueryCalls.push(queryInfo);
          return options.tabs ?? [{ id: 1 }, { id: 2 }];
        },
        sendMessage: async (tabId, message) => {
          tabMessageCalls.push({ tabId, message });
        },
        update: async (tabId, props) => {
          tabUpdateCalls.push({ tabId, props });
        },
      },
      windows: {
        create: async () => {
          windowCreateCalls += 1;
        },
        update: async (windowId, props) => {
          windowUpdateCalls.push({ windowId, props });
        },
      },
    },
    fetch: async (url, init) => {
      if (String(url) === 'http://127.0.0.1:8766/wait') {
        companionCalls += 1;
        companionWaitCalls += 1;
        if (!companionAvailable) throw new Error('Failed to fetch');
        return new Promise((resolve, reject) => {
          let settled = false;
          const waiter = {
            resolve: (reviewed) => {
              if (settled) return;
              settled = true;
              resolve({
                ok: true,
                status: 200,
                json: async () => ({ ok: true, reviewed }),
              });
            },
          };
          companionWaiters.push(waiter);
          const signal = init && init.signal;
          if (signal) {
            const onAbort = () => {
              if (settled) return;
              settled = true;
              const index = companionWaiters.indexOf(waiter);
              if (index >= 0) companionWaiters.splice(index, 1);
              const error = new Error('Aborted');
              error.name = 'AbortError';
              reject(error);
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }
        });
      }
      if (String(url).startsWith('http://127.0.0.1:8766/')) {
        companionCalls += 1;
        if (
          String(url) === 'http://127.0.0.1:8766/progress' &&
          init &&
          typeof init.body === 'string'
        ) {
          companionProgressCalls.push(JSON.parse(init.body));
        }
        if (!companionAvailable) throw new Error('Failed to fetch');
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true }),
        };
      }
      const body = JSON.parse(init.body);
      fetchCalls.push({ url, body });
      if (ankiError) throw new Error(ankiError);
      if (body.action === 'sync') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: null, error: null }),
        };
      }
      if (body.action === 'getNumCardsReviewedToday') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: ankiCount, error: null }),
        };
      }
      if (body.action === 'deckNames') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ result: ['Default'], error: null }),
        };
      }
      if (body.action === 'getDeckStats') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            result: {
              1: {
                deck_id: 1,
                name: 'Default',
                new_count: ankiAvailable,
                learn_count: 0,
                review_count: 0,
                total_in_deck: ankiAvailable,
              },
            },
            error: null,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: null, error: `unexpected action ${body.action}` }),
      };
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(sharedSource, context, { filename: 'shared.js' });
  vm.runInContext(backgroundSource, context, { filename: 'background.js' });

  function send(message, sender = {}) {
    return new Promise((resolve, reject) => {
      if (!listener) {
        reject(new Error('background listener was not registered'));
        return;
      }
      const returned = listener(message, sender, (response) => {
        resolve(
          response === undefined
            ? response
            : JSON.parse(JSON.stringify(response)),
        );
      });
      if (returned !== true) {
        reject(new Error('message listener did not keep the channel open'));
      }
    });
  }

  return {
    send,
    store,
    fetchCalls,
    setAnkiCount: (value) => {
      ankiCount = value;
    },
    setAnkiAvailable: (value) => {
      ankiAvailable = value;
    },
    setAnkiError: (message) => {
      ankiError = message;
    },
    getAnkiError: () => ankiError,
    getCompanionCalls: () => companionCalls,
    getCompanionWaitCalls: () => companionWaitCalls,
    getCompanionProgressCalls: () =>
      JSON.parse(JSON.stringify(companionProgressCalls)),
    emitCompanionReview: (reviewed = true) => {
      const waiters = companionWaiters.splice(0);
      for (const waiter of waiters) waiter.resolve(reviewed);
    },
    setCompanionAvailable: (value) => {
      companionAvailable = value;
    },
    getTabQueryCalls: () => JSON.parse(JSON.stringify(tabQueryCalls)),
    getTabMessageCalls: () => JSON.parse(JSON.stringify(tabMessageCalls)),
    getOpenPopupCalls: () => openPopupCalls,
    getWindowCreateCalls: () => windowCreateCalls,
    getTabUpdateCalls: () => JSON.parse(JSON.stringify(tabUpdateCalls)),
    getWindowUpdateCalls: () => JSON.parse(JSON.stringify(windowUpdateCalls)),
  };
}

async function waitForCompanionWait(harness, minimum = 1) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (harness.getCompanionWaitCalls() >= minimum) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('companion long-poll request was not started');
}

async function sendTicks(harness, host, totalMs) {
  let remaining = totalMs;
  let response = null;
  while (remaining > 0) {
    const chunk = Math.min(remaining, 30000);
    response = await harness.send({
      type: 'TICK',
      host,
      elapsedMs: chunk,
    });
    remaining -= chunk;
  }
  return response;
}

test('GET_STATUS returns unmatched when there are no rules', async () => {
  const harness = createHarness();
  const response = await harness.send({
    type: 'GET_STATUS',
    host: 'example.com',
  });

  assert.deepEqual(response, { ok: true, matched: false, rules: [] });
});

test('a global time rule accumulates one budget across different sites and blocks everywhere', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 5,
        repsRequired: 2,
      },
    ],
    ankiCount: 7,
  });

  let response = await sendTicks(harness, 'twitter.com', 180000);
  assert.equal(response.rules[0].blocked, false);
  assert.equal(response.rules[0].accumulatedMs, 180000);

  response = await sendTicks(harness, 'youtube.com', 120000);
  const blocked = response.rules[0];
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.accumulatedMs, 300000);
  assert.equal(blocked.baselineReps, 7);
  assert.equal(blocked.todayReps, 7);
  assert.equal(blocked.repsDone, 0);
  assert.equal(blocked.repsRemaining, 2);
  assert.equal(blocked.ankiError, null);
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.body.action),
    ['sync', 'getNumCardsReviewedToday', 'sync', 'deckNames', 'getDeckStats'],
  );

  const otherSite = await harness.send({
    type: 'GET_STATUS',
    host: 'somewhere-else.example',
  });
  assert.equal(otherSite.matched, true);
  assert.equal(otherSite.rules[0].id, 'global-time');
  assert.equal(otherSite.rules[0].blocked, true);

  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'youtube.com',
    ruleId: 'global-time',
  });
  assert.equal(response.rules[0].blocked, true);
  assert.equal(response.rules[0].repsRemaining, 2);

  harness.setAnkiCount(8);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'youtube.com',
    ruleId: 'global-time',
  });
  assert.equal(response.rules[0].blocked, true);
  assert.equal(response.rules[0].repsDone, 1);
  assert.equal(response.rules[0].repsRemaining, 1);

  harness.setAnkiCount(9);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'youtube.com',
    ruleId: 'global-time',
  });
  const unlocked = response.rules[0];
  assert.equal(unlocked.blocked, false);
  assert.equal(unlocked.accumulatedMs, 0);
  assert.equal(unlocked.eventCount, 0);
  assert.equal(unlocked.repsDone, 2);
  assert.equal(unlocked.repsRemaining, 0);
  assert.equal(typeof unlocked.unlockedAt, 'number');

  const afterUnlock = await harness.send({
    type: 'GET_STATUS',
    host: 'twitter.com',
  });
  assert.equal(afterUnlock.rules[0].blocked, false);
  assert.equal(afterUnlock.rules[0].accumulatedMs, 0);
});

test('global rules run alongside matching site rules without sharing their state', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 5,
        repsRequired: 1,
      },
      {
        id: 'example-time',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'time',
        intervalMinutes: 1,
        repsRequired: 1,
      },
    ],
    ankiCount: 2,
  });

  let response = await sendTicks(harness, 'example.com', 60000);
  assert.equal(response.rules.length, 2);
  const globalStatus = response.rules.find((rule) => rule.id === 'global-time');
  const siteStatus = response.rules.find((rule) => rule.id === 'example-time');
  assert.equal(globalStatus.blocked, false);
  assert.equal(globalStatus.accumulatedMs, 60000);
  assert.equal(siteStatus.blocked, true);
  assert.equal(siteStatus.baselineReps, 2);

  const otherSite = await harness.send({
    type: 'GET_STATUS',
    host: 'other.example',
  });
  assert.deepEqual(
    otherSite.rules.map((rule) => rule.id),
    ['global-time'],
  );
  assert.equal(otherSite.rules[0].blocked, false);
  assert.equal(otherSite.rules[0].accumulatedMs, 60000);

  harness.setAnkiCount(3);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'example-time',
  });
  const unlockedSite = response.rules.find((rule) => rule.id === 'example-time');
  const stillGlobal = response.rules.find((rule) => rule.id === 'global-time');
  assert.equal(unlockedSite.blocked, false);
  assert.equal(unlockedSite.accumulatedMs, 0);
  assert.equal(stillGlobal.blocked, false);
  assert.equal(stillGlobal.accumulatedMs, 60000);
});

test('a site rule only affects its own site', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'example-time',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'time',
        intervalMinutes: 1,
        repsRequired: 1,
      },
    ],
  });

  const blocked = await sendTicks(harness, 'example.com', 60000);
  assert.equal(blocked.rules[0].blocked, true);

  const other = await harness.send({
    type: 'GET_STATUS',
    host: 'other.example',
  });
  assert.equal(other.matched, false);
  assert.deepEqual(other.rules, []);
});

test('global press rules count clicks across sites', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-press',
        scope: 'global',
        trigger: 'press',
        triggerCount: 3,
        repsRequired: 1,
      },
    ],
    ankiCount: 0,
  });

  let response = await harness.send({
    type: 'PRESS',
    host: 'twitter.com',
    count: 2,
  });
  assert.equal(response.rules[0].blocked, false);
  assert.equal(response.rules[0].eventCount, 2);

  response = await harness.send({
    type: 'PRESS',
    host: 'youtube.com',
    count: 1,
  });
  assert.equal(response.rules[0].blocked, true);
  assert.equal(response.rules[0].eventCount, 3);
  assert.equal(response.rules[0].baselineReps, 0);
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.body.action),
    ['sync', 'getNumCardsReviewedToday', 'sync', 'deckNames', 'getDeckStats'],
  );

  harness.setAnkiCount(1);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'youtube.com',
    ruleId: 'global-press',
  });
  assert.equal(response.rules[0].blocked, false);
  assert.equal(response.rules[0].eventCount, 0);
});

test('page load rules count page loads for the matching site', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'youtube-loads',
        scope: 'site',
        pattern: 'youtube.com',
        trigger: 'page_load',
        triggerCount: 2,
        repsRequired: 1,
      },
    ],
    ankiCount: 4,
  });

  let response = await harness.send({
    type: 'PAGE_LOAD',
    host: 'youtube.com',
  });
  assert.equal(response.rules[0].blocked, false);
  assert.equal(response.rules[0].eventCount, 1);

  const unrelated = await harness.send({
    type: 'PAGE_LOAD',
    host: 'example.com',
  });
  assert.equal(unrelated.matched, false);

  response = await harness.send({
    type: 'PAGE_LOAD',
    host: 'youtube.com',
  });
  assert.equal(response.rules[0].blocked, true);
  assert.equal(response.rules[0].eventCount, 2);
  assert.equal(response.rules[0].baselineReps, 4);
});

test('a blocked rule does not keep accumulating events or time', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-press',
        scope: 'global',
        trigger: 'press',
        triggerCount: 2,
        repsRequired: 1,
      },
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 1,
      },
    ],
    ankiCount: 0,
  });

  let response = await harness.send({
    type: 'PRESS',
    host: 'a.example',
    count: 2,
  });
  assert.equal(
    response.rules.find((rule) => rule.id === 'global-press').blocked,
    true,
  );

  response = await harness.send({
    type: 'PRESS',
    host: 'b.example',
    count: 10,
  });
  assert.equal(
    response.rules.find((rule) => rule.id === 'global-press').eventCount,
    2,
  );

  response = await harness.send({
    type: 'TICK',
    host: 'b.example',
    elapsedMs: 30000,
  });
  const timeRule = response.rules.find((rule) => rule.id === 'global-time');
  assert.equal(timeRule.blocked, true);
  assert.equal(timeRule.accumulatedMs, 30000);

  harness.setAnkiCount(1);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'b.example',
    ruleId: 'global-press',
  });
  const unlockedPress = response.rules.find(
    (rule) => rule.id === 'global-press',
  );
  const stillBlockedTime = response.rules.find(
    (rule) => rule.id === 'global-time',
  );
  assert.equal(unlockedPress.blocked, false);
  assert.equal(unlockedPress.eventCount, 0);
  assert.equal(stillBlockedTime.blocked, true);
});

test('sets the baseline on the first successful Anki read after an AnkiConnect error', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 2,
      },
    ],
  });
  harness.setAnkiError('Anki is not running');

  let response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  let status = response.rules[0];
  assert.equal(status.blocked, true);
  assert.equal(status.baselineReps, null);
  assert.equal(status.todayReps, null);
  assert.equal(status.repsDone, null);
  assert.match(status.ankiError, /Anki is not running/);

  harness.setAnkiError(null);
  harness.setAnkiCount(5);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'global-time',
  });
  status = response.rules[0];
  assert.equal(status.blocked, true);
  assert.equal(status.baselineReps, 5);
  assert.equal(status.todayReps, 5);
  assert.equal(status.repsDone, 0);
  assert.equal(status.repsRemaining, 2);
  assert.equal(status.ankiError, null);

  harness.setAnkiCount(7);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'global-time',
  });
  assert.equal(response.rules[0].blocked, false);
});

test('unlocks once all available Anki reviews are finished even below the required count', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'site-time',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'time',
        intervalMinutes: 1,
        repsRequired: 5,
      },
    ],
    ankiCount: 10,
  });

  let response = await sendTicks(harness, 'example.com', 60000);
  assert.equal(response.rules[0].blocked, true);

  harness.setAnkiCount(12);
  harness.setAnkiAvailable(3);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'site-time',
  });
  assert.equal(response.rules[0].blocked, true);
  assert.equal(response.rules[0].repsDone, 2);
  assert.equal(response.rules[0].repsRemaining, 3);

  harness.setAnkiCount(13);
  harness.setAnkiAvailable(0);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'site-time',
  });
  assert.equal(response.rules[0].blocked, false);
  assert.equal(response.rules[0].eventCount, 0);
  assert.equal(response.rules[0].repsRemaining, 0);
});

test('does not block when no Anki reviews are available to do', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 2,
      },
    ],
    ankiCount: 99,
    ankiAvailable: 0,
  });

  let response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, false);
  assert.equal(response.rules[0].accumulatedMs, 0);
  assert.equal(response.rules[0].eventCount, 0);

  const status = await harness.send({
    type: 'GET_STATUS',
    host: 'example.com',
  });
  assert.equal(status.rules[0].blocked, false);

  harness.setAnkiAvailable(2);
  response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, true);
  assert.equal(response.rules[0].repsRemaining, 2);
});

test('uses the configured local AnkiConnect URL and optional API key', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 1,
      },
    ],
    settings: {
      ankiConnectUrl: 'http://localhost:8765',
      apiKey: 'secret-key',
    },
    ankiCount: 3,
  });

  const response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, true);
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.body.action),
    ['sync', 'getNumCardsReviewedToday', 'sync', 'deckNames', 'getDeckStats'],
  );
  for (const call of harness.fetchCalls) {
    assert.equal(call.url, 'http://localhost:8765/');
    assert.equal(call.body.version, 6);
    assert.equal(call.body.key, 'secret-key');
  }
});

test('syncs with Anki before and after each review check by default', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 1,
      },
    ],
    ankiCount: 4,
  });

  let response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, true);
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.body.action),
    ['sync', 'getNumCardsReviewedToday', 'sync', 'deckNames', 'getDeckStats'],
  );

  harness.setAnkiCount(5);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'global-time',
  });
  assert.equal(response.rules[0].blocked, false);
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.body.action),
    [
      'sync',
      'getNumCardsReviewedToday',
      'sync',
      'deckNames',
      'getDeckStats',
      'sync',
      'getNumCardsReviewedToday',
      'sync',
    ],
  );
});

test('skips Anki sync when the sync-before-and-after setting is disabled', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 1,
      },
    ],
    settings: {
      ankiConnectUrl: 'http://127.0.0.1:8765/',
      apiKey: '',
      syncBeforeAndAfter: false,
    },
    ankiCount: 0,
  });

  const response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, true);
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.body.action),
    ['getNumCardsReviewedToday', 'deckNames', 'getDeckStats'],
  );
});

test('reports an Anki sync error instead of checking the review count', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 1,
      },
    ],
  });
  harness.setAnkiError('sync failed');

  const response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, true);
  assert.match(response.rules[0].ankiError, /sync failed/);
  assert.deepEqual(
    harness.fetchCalls.map((call) => call.body.action),
    ['sync'],
  );
});

test('RESET_RULE_STATE clears only the requested rule and OPEN_POPUP opens the popup', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 1,
      },
      {
        id: 'example-press',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'press',
        triggerCount: 2,
        repsRequired: 1,
      },
    ],
    runtimeState: {
      'global-time': {
        accumulatedMs: 20000,
        eventCount: 0,
        blocked: false,
        baselineReps: null,
        blockedAt: null,
        unlockedAt: null,
      },
      'example-press': {
        accumulatedMs: 0,
        eventCount: 1,
        blocked: false,
        baselineReps: null,
        blockedAt: null,
        unlockedAt: null,
      },
    },
  });

  let response = await harness.send({
    type: 'RESET_RULE_STATE',
    ruleId: 'global-time',
  });
  assert.deepEqual(response, { ok: true });
  assert.equal(harness.store.runtimeState['global-time'], undefined);
  assert.equal(harness.store.runtimeState['example-press'].eventCount, 1);

  response = await harness.send({ type: 'OPEN_POPUP' });
  assert.deepEqual(response, { ok: true });
  assert.equal(harness.getOpenPopupCalls(), 1);
  assert.equal(harness.getWindowCreateCalls(), 0);
});

test('OPEN_ANKI raises Anki via companion add-on without navigating', async () => {
  const companionHarness = createHarness({ companionAvailable: true });
  let response = await companionHarness.send({ type: 'OPEN_ANKI' });
  assert.deepEqual(response, { ok: true });
  assert.equal(companionHarness.getCompanionCalls(), 1);
  assert.deepEqual(companionHarness.fetchCalls, []);

  const harness = createHarness();
  response = await harness.send({ type: 'OPEN_ANKI' });
  assert.equal(response.ok, false);
  assert.match(response.error, /Could not focus Anki/);
  assert.match(response.error, /companion add-on/i);
  assert.equal(harness.getCompanionCalls(), 1);
  assert.deepEqual(harness.fetchCalls, []);
});

test('publishes review progress to the companion add-on while blocked and clears it on unlock', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 3,
      },
    ],
    ankiCount: 2,
    companionAvailable: true,
  });

  let response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, true);
  assert.deepEqual(harness.getCompanionProgressCalls(), [
    {
      active: true,
      ruleId: 'global-time',
      host: 'example.com',
      label: 'All browsing',
      done: 0,
      required: 3,
    },
  ]);

  harness.setAnkiCount(4);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'global-time',
  });
  assert.equal(response.rules[0].blocked, true);
  assert.equal(response.rules[0].repsDone, 2);
  assert.deepEqual(harness.getCompanionProgressCalls().at(-1), {
    active: true,
    ruleId: 'global-time',
    host: 'example.com',
    label: 'All browsing',
    done: 2,
    required: 3,
  });

  harness.setAnkiCount(5);
  response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'global-time',
  });
  assert.equal(response.rules[0].blocked, false);
  assert.deepEqual(harness.getCompanionProgressCalls().at(-1), {
    active: false,
  });
});

test('notifies tabs immediately when the companion add-on reports an answered review', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 2,
      },
    ],
    ankiCount: 1,
    companionAvailable: true,
  });

  let response = await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  assert.equal(response.rules[0].blocked, true);

  await waitForCompanionWait(harness);
  harness.emitCompanionReview(true);
  await waitForCompanionWait(harness, 2);

  assert.deepEqual(harness.getTabQueryCalls(), [{}]);
  assert.deepEqual(harness.getTabMessageCalls(), [
    { tabId: 1, message: { type: 'REVIEWS_UPDATED' } },
    { tabId: 2, message: { type: 'REVIEWS_UPDATED' } },
  ]);
});

test('does not notify tabs when the companion add-on wait reports no review', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 2,
      },
    ],
    ankiCount: 1,
    companionAvailable: true,
  });

  await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  await waitForCompanionWait(harness);
  harness.emitCompanionReview(false);
  await waitForCompanionWait(harness, 2);

  assert.deepEqual(harness.getTabQueryCalls(), []);
  assert.deepEqual(harness.getTabMessageCalls(), []);
});

test('publishes companion progress for the next blocking rule after an unlock', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'global-time',
        scope: 'global',
        trigger: 'time',
        intervalMinutes: 0.5,
        repsRequired: 2,
      },
      {
        id: 'example-press',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'press',
        triggerCount: 1,
        repsRequired: 4,
      },
    ],
    ankiCount: 1,
    companionAvailable: true,
  });

  await harness.send({
    type: 'TICK',
    host: 'example.com',
    elapsedMs: 30000,
  });
  await harness.send({
    type: 'PRESS',
    host: 'example.com',
    count: 1,
  });
  assert.deepEqual(harness.getCompanionProgressCalls().at(-1), {
    active: true,
    ruleId: 'global-time',
    host: 'example.com',
    label: 'All browsing',
    done: 0,
    required: 2,
  });

  harness.setAnkiCount(3);
  let response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'global-time',
  });
  assert.equal(response.rules[0].blocked, false);
  assert.equal(response.rules[1].blocked, true);
  assert.deepEqual(harness.getCompanionProgressCalls().at(-1), {
    active: true,
    ruleId: 'example-press',
    host: 'example.com',
    label: 'example.com',
    done: 2,
    required: 4,
  });
});

test('CHECK_UNLOCK focuses the browser once all blocking rules unlock', async () => {
  const harness = createHarness({
    rules: [
      {
        id: 'site-time-one',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'time',
        intervalMinutes: 1,
        repsRequired: 1,
      },
      {
        id: 'site-time-two',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'time',
        intervalMinutes: 1,
        repsRequired: 1,
      },
    ],
    ankiCount: 0,
  });

  let response = await sendTicks(harness, 'example.com', 60000);
  assert.equal(response.rules.every((rule) => rule.blocked), true);

  harness.setAnkiCount(1);
  const sender = { tab: { id: 42, windowId: 7 } };
  response = await harness.send(
    { type: 'CHECK_UNLOCK', host: 'example.com', ruleId: 'site-time-one' },
    sender,
  );
  assert.equal(
    response.rules.find((rule) => rule.id === 'site-time-one').blocked,
    false,
  );
  assert.equal(
    response.rules.find((rule) => rule.id === 'site-time-two').blocked,
    true,
  );
  assert.deepEqual(harness.getTabUpdateCalls(), []);
  assert.deepEqual(harness.getWindowUpdateCalls(), []);

  response = await harness.send(
    { type: 'CHECK_UNLOCK', host: 'example.com', ruleId: 'site-time-two' },
    sender,
  );
  assert.equal(response.rules.every((rule) => !rule.blocked), true);
  assert.deepEqual(harness.getTabUpdateCalls(), [
    { tabId: 42, props: { active: true } },
  ]);
  assert.deepEqual(harness.getWindowUpdateCalls(), [
    { windowId: 7, props: { focused: true } },
  ]);
});

test('rejects invalid and unknown messages', async () => {
  const harness = createHarness();
  assert.equal((await harness.send(null)).ok, false);
  assert.equal(
    (await harness.send({ type: 'NOT_A_REAL_MESSAGE' })).ok,
    false,
  );
});

test('statistics are opt-in and record global, site, and rule scopes', async () => {
  const rules = [
    {
      id: 'site-time',
      scope: 'site',
      pattern: 'example.com',
      trigger: 'time',
      intervalMinutes: 1,
      repsRequired: 2,
    },
    {
      id: 'global-press',
      scope: 'global',
      trigger: 'press',
      triggerCount: 5,
      repsRequired: 100,
    },
  ];

  const offHarness = createHarness({ rules, ankiCount: 5 });
  await sendTicks(offHarness, 'example.com', 60000);
  assert.equal(offHarness.store.statistics, undefined);

  const harness = createHarness({
    rules,
    ankiCount: 5,
    settings: {
      ankiConnectUrl: 'http://127.0.0.1:8765/',
      apiKey: '',
      trackStatistics: true,
    },
  });

  await sendTicks(harness, 'www.example.com', 60000);
  await harness.send({
    type: 'PRESS',
    host: 'www.example.com',
    count: 2,
  });

  let stats = harness.store.statistics;
  assert.equal(stats.global.activeMs, 60000);
  assert.equal(stats.global.clicks, 2);
  assert.equal(stats.global.blocks, 1);
  assert.equal(stats.sites['example.com'].activeMs, 60000);
  assert.equal(stats.sites['example.com'].clicks, 2);
  assert.equal(stats.sites['example.com'].blocks, 1);
  assert.equal(stats.rules['site-time'].activeMs, 60000);
  assert.equal(stats.rules['site-time'].blocks, 1);
  assert.equal(stats.rules['global-press'].clicks, 2);
  assert.equal(stats.rules['site-time'].clicks, 0);

  harness.setAnkiCount(7);
  const unlock = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'site-time',
  });
  assert.equal(unlock.ok, true);
  stats = harness.store.statistics;
  assert.equal(stats.global.unlocks, 1);
  assert.equal(stats.global.reviews, 2);
  assert.equal(stats.sites['example.com'].unlocks, 1);
  assert.equal(stats.sites['example.com'].reviews, 2);
  assert.equal(stats.rules['site-time'].unlocks, 1);
  assert.equal(stats.rules['site-time'].reviews, 2);
  assert.ok(stats.global.blockedMs >= 0);
  assert.equal(stats.sites['example.com'].blockedMs, stats.global.blockedMs);
  assert.equal(stats.rules['site-time'].blockedMs, stats.global.blockedMs);

  const cleared = await harness.send({ type: 'CLEAR_STATISTICS' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.statistics.global.activeMs, 0);
  assert.equal(cleared.statistics.global.blocks, 0);
  assert.deepEqual(cleared.statistics.sites, {});
  assert.deepEqual(cleared.statistics.rules, {});
  assert.equal(harness.store.statistics.global.clicks, 0);
});

test('blocked time is credited to the original site and rule on unlock', async () => {
  const blockedAt = Date.now() - 60000;
  const harness = createHarness({
    rules: [
      {
        id: 'site-time',
        scope: 'site',
        pattern: 'example.com',
        trigger: 'time',
        intervalMinutes: 1,
        repsRequired: 1,
      },
    ],
    runtimeState: {
      'site-time': {
        accumulatedMs: 60000,
        blocked: true,
        baselineReps: 5,
        blockedAt,
        blockedHost: 'www.example.com',
      },
    },
    ankiCount: 6,
    settings: {
      ankiConnectUrl: 'http://127.0.0.1:8765/',
      apiKey: '',
      trackStatistics: true,
    },
  });

  const response = await harness.send({
    type: 'CHECK_UNLOCK',
    host: 'example.com',
    ruleId: 'site-time',
  });
  assert.equal(response.rules[0].blocked, false);

  const stats = harness.store.statistics;
  for (const bucket of [
    stats.global,
    stats.sites['example.com'],
    stats.rules['site-time'],
  ]) {
    assert.ok(bucket, 'expected statistics bucket');
    assert.ok(bucket.blockedMs >= 59000 && bucket.blockedMs < 70000);
    assert.equal(bucket.unlocks, 1);
    assert.equal(bucket.reviews, 1);
  }
});
