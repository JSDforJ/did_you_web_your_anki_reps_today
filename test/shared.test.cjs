const test = require('node:test');
const assert = require('node:assert/strict');
const Shared = require('../src/shared.js');

test('normalizes site patterns and matches subdomains', () => {
  assert.equal(Shared.normalizeSitePattern('https://www.Example.com/watch?v=1#x'), 'example.com');
  assert.equal(Shared.normalizeSitePattern('*.youtube.com'), 'youtube.com');
  assert.equal(Shared.normalizeSitePattern('localhost:3000'), 'localhost');
  assert.equal(Shared.normalizeSitePattern('not a url!'), '');
  assert.equal(Shared.normalizeSitePattern('https://[::1]/'), '');

  assert.equal(Shared.hostMatchesPattern('www.example.com', 'example.com'), true);
  assert.equal(Shared.hostMatchesPattern('mail.google.com', 'google.com'), true);
  assert.equal(Shared.hostMatchesPattern('example.com', 'example.com'), true);
  assert.equal(Shared.hostMatchesPattern('notexample.com', 'example.com'), false);
  assert.equal(Shared.hostMatchesPattern('example.com', 'mail.example.com'), false);
});

test('normalizes old time rules into the new rule schema', () => {
  const rule = Shared.normalizeRule({
    id: 'rule-1',
    pattern: 'https://www.youtube.com/',
    intervalMinutes: 15,
    repsRequired: 10,
  });

  assert.deepEqual(rule, {
    id: 'rule-1',
    scope: 'site',
    pattern: 'youtube.com',
    trigger: 'time',
    intervalMinutes: 15,
    triggerCount: 1,
    repsRequired: 10,
    enabled: true,
  });
});

test('normalizes global and event rules and validates their required values', () => {
  const globalRule = Shared.normalizeRule({
    id: 'g',
    scope: 'global',
    pattern: 'ignored.example',
    trigger: 'press',
    triggerCount: 25,
    repsRequired: 5,
  });
  assert.deepEqual(globalRule, {
    id: 'g',
    scope: 'global',
    pattern: '',
    trigger: 'press',
    intervalMinutes: 0,
    triggerCount: 25,
    repsRequired: 5,
    enabled: true,
  });

  const pageLoadRule = Shared.normalizeRule({
    id: 'p',
    scope: 'site',
    pattern: 'example.com',
    trigger: 'page_load',
    triggerCount: 3,
    repsRequired: 2,
  });
  assert.equal(pageLoadRule.trigger, 'page_load');
  assert.equal(pageLoadRule.triggerCount, 3);

  assert.equal(
    Shared.normalizeRule({
      id: 't',
      scope: 'global',
      trigger: 'time',
      intervalMinutes: 0,
      repsRequired: 1,
    }),
    null,
  );
  assert.equal(
    Shared.normalizeRule({
      id: 't',
      scope: 'site',
      pattern: 'example.com',
      trigger: 'time',
      intervalMinutes: 5,
      repsRequired: 0,
    }),
    null,
  );
  assert.equal(
    Shared.normalizeRule({
      id: 's',
      scope: 'site',
      pattern: '',
      trigger: 'time',
      intervalMinutes: 5,
      repsRequired: 1,
    }),
    null,
  );
  assert.equal(
    Shared.normalizeRule({
      id: 'press',
      trigger: 'press',
      triggerCount: 0,
      repsRequired: 1,
    }),
    null,
  );
  assert.equal(
    Shared.normalizeRule({
      id: 'load',
      scope: 'global',
      trigger: 'page_load',
      triggerCount: 1.5,
      repsRequired: 1,
    }),
    null,
  );
});

test('finds all global rules plus the most-specific site rules', () => {
  const rules = [
    { id: 'g1', scope: 'global', trigger: 'time', intervalMinutes: 5, repsRequired: 1 },
    { id: 'g2', scope: 'global', trigger: 'press', triggerCount: 10, repsRequired: 1 },
    { id: 'google', pattern: 'google.com', trigger: 'time', intervalMinutes: 15, repsRequired: 2 },
    { id: 'mail', pattern: 'mail.google.com', trigger: 'time', intervalMinutes: 5, repsRequired: 2 },
    { id: 'yt', pattern: 'youtube.com', trigger: 'page_load', triggerCount: 2, repsRequired: 3 },
    { id: 'off', pattern: 'youtube.com', trigger: 'press', triggerCount: 2, repsRequired: 3, enabled: false },
  ];

  const mailRules = Shared.findMatchingRules(rules, 'mail.google.com');
  assert.deepEqual(
    mailRules.map((rule) => rule.id),
    ['g1', 'g2', 'mail'],
  );

  const googleRules = Shared.findMatchingRules(rules, 'www.google.com');
  assert.deepEqual(
    googleRules.map((rule) => rule.id),
    ['g1', 'g2', 'google'],
  );

  const youtubeRules = Shared.findMatchingRules(rules, 'youtube.com');
  assert.deepEqual(
    youtubeRules.map((rule) => rule.id),
    ['g1', 'g2', 'yt'],
  );

  const otherRules = Shared.findMatchingRules(rules, 'news.example');
  assert.deepEqual(
    otherRules.map((rule) => rule.id),
    ['g1', 'g2'],
  );
});

test('keeps multiple site rules with the same most-specific pattern', () => {
  const rules = [
    { id: 'a', pattern: 'example.com', trigger: 'time', intervalMinutes: 5, repsRequired: 1 },
    { id: 'b', pattern: 'example.com', trigger: 'press', triggerCount: 5, repsRequired: 1 },
  ];

  assert.deepEqual(
    Shared.findMatchingRules(rules, 'example.com').map((rule) => rule.id),
    ['a', 'b'],
  );
});

test('rule helpers handle intervals, trigger counts, and state defaults', () => {
  assert.equal(Shared.ruleIntervalMs({ intervalMinutes: 5 }), 300000);
  assert.equal(Shared.ruleIntervalMs({ intervalMinutes: 0 }), 0);
  assert.equal(Shared.ruleIntervalMs({ intervalMinutes: -2 }), 0);
  assert.equal(Shared.ruleTriggerCount({ triggerCount: 7 }), 7);
  assert.equal(Shared.ruleTriggerCount({ triggerCount: 0 }), 1);

  assert.deepEqual(Shared.createRuleState(), {
    accumulatedMs: 0,
    eventCount: 0,
    blocked: false,
    baselineReps: null,
    blockedAt: null,
    unlockedAt: null,
    blockedHost: '',
  });
  assert.deepEqual(
    Shared.normalizeRuleState({
      accumulatedMs: 12000,
      eventCount: 9,
      blocked: true,
      blockedHost: 'www.Example.com',
    }),
    {
      accumulatedMs: 12000,
      eventCount: 9,
      blocked: true,
      baselineReps: null,
      blockedAt: null,
      unlockedAt: null,
      blockedHost: 'example.com',
    },
  );
});

test('normalizes statistics counters and scopes', () => {
  assert.equal(Shared.DEFAULT_SETTINGS.trackStatistics, false);
  assert.deepEqual(Shared.createStatCounters(), {
    activeMs: 0,
    clicks: 0,
    pageLoads: 0,
    blocks: 0,
    blockedMs: 0,
    unlocks: 0,
    reviews: 0,
  });
  assert.deepEqual(
    Shared.normalizeStatCounters({
      activeMs: 1234.9,
      clicks: -3,
      pageLoads: '2',
      blocks: 1,
      blockedMs: 5000,
      unlocks: 2,
      reviews: 4,
    }),
    {
      activeMs: 1234,
      clicks: 0,
      pageLoads: 2,
      blocks: 1,
      blockedMs: 5000,
      unlocks: 2,
      reviews: 4,
    },
  );

  const stats = Shared.normalizeStatistics({
    since: 1700000000000,
    global: { clicks: 3 },
    sites: { 'WWW.Example.com': { activeMs: 9000 } },
    rules: { r1: { blocks: 2 } },
  });
  assert.equal(stats.since, 1700000000000);
  assert.equal(stats.global.clicks, 3);
  assert.deepEqual(stats.sites, {
    'example.com': {
      activeMs: 9000,
      clicks: 0,
      pageLoads: 0,
      blocks: 0,
      blockedMs: 0,
      unlocks: 0,
      reviews: 0,
    },
  });
  assert.equal(stats.rules.r1.blocks, 2);
});

test('describes triggers and scopes', () => {
  assert.equal(
    Shared.describeTrigger({ trigger: 'time', intervalMinutes: 15 }),
    'Every 15 min',
  );
  assert.equal(
    Shared.describeTrigger({ trigger: 'press', triggerCount: 1 }),
    'Every click',
  );
  assert.equal(
    Shared.describeTrigger({ trigger: 'press', triggerCount: 25 }),
    'Every 25 clicks',
  );
  assert.equal(
    Shared.describeTrigger({ trigger: 'page_load', triggerCount: 5 }),
    'Every 5 page loads',
  );
  assert.equal(Shared.describeScope({ scope: 'global', pattern: '' }), 'All browsing');
  assert.equal(Shared.describeScope({ scope: 'site', pattern: 'example.com' }), 'example.com');
});

test('normalizes triggers and ignores non-mouse/touch pointer events', () => {
  assert.equal(Shared.normalizeTrigger('press'), 'press');
  assert.equal(Shared.normalizeTrigger('page_load'), 'page_load');
  assert.equal(Shared.normalizeTrigger('anything-else'), 'time');

  assert.equal(Shared.isCountablePointerEvent({ pointerType: 'mouse', button: 0 }), true);
  assert.equal(Shared.isCountablePointerEvent({ pointerType: 'mouse', button: 2 }), false);
  assert.equal(Shared.isCountablePointerEvent({ pointerType: 'touch', button: 0 }), true);
  assert.equal(Shared.isCountablePointerEvent({ pointerType: 'pen', button: 0 }), false);
  assert.equal(Shared.isCountablePointerEvent({}), false);
  assert.equal(Shared.isCountablePointerEvent(null), false);
});

test('settings only allow local AnkiConnect URLs', () => {
  assert.equal(Shared.isValidAnkiUrl('http://127.0.0.1:8765/'), true);
  assert.equal(Shared.isValidAnkiUrl('https://localhost:8765'), true);
  assert.equal(Shared.isValidAnkiUrl('http://example.com:8765'), false);
  assert.equal(Shared.isValidAnkiUrl('file:///tmp/anki'), false);
  assert.equal(Shared.isValidAnkiUrl('not a url'), false);

  assert.equal(
    Shared.normalizeAnkiUrl('http://127.0.0.1:8765'),
    'http://127.0.0.1:8765/',
  );
  assert.equal(
    Shared.normalizeSettings({ ankiConnectUrl: 'http://evil.example', apiKey: '  key  ' }).ankiConnectUrl,
    Shared.DEFAULT_SETTINGS.ankiConnectUrl,
  );
  assert.equal(
    Shared.normalizeSettings({ apiKey: '  key  ' }).apiKey,
    'key',
  );
  assert.equal(Shared.DEFAULT_SETTINGS.syncBeforeAndAfter, true);
  assert.equal(Shared.normalizeSettings({}).syncBeforeAndAfter, true);
  assert.equal(
    Shared.normalizeSettings({ syncBeforeAndAfter: false }).syncBeforeAndAfter,
    false,
  );
  assert.equal(
    Shared.normalizeSettings({ syncBeforeAndAfter: 'false' }).syncBeforeAndAfter,
    true,
  );
});
