import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  STARTUP_GATE_TIMEOUT_MS,
  LAST_MEMBER_STORAGE_KEY,
  hasSavedMemberHint,
  writeMemberHint,
  shouldShowStartupGate,
  shouldResolveMemberSession,
} from '../utils/startupGate.ts';

test('guests open immediately, including returning guests who prefer studio', () => {
  for (const resolved of [false, true]) {
    assert.equal(shouldShowStartupGate(false, resolved), false);
  }
  assert.equal(hasSavedMemberHint({ getItem: key => key === 'pixtaffy_prefer_studio' ? 'true' : null }), false);
});

test('saved members wait only until auth resolves or the short timeout releases it', () => {
  assert.equal(STARTUP_GATE_TIMEOUT_MS, 1500);
  assert.equal(shouldShowStartupGate(true, false), true);
  assert.equal(shouldShowStartupGate(true, true), false);
});

test('member hint is set for members and cleared for null or anonymous sessions', () => {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  assert.equal(hasSavedMemberHint(storage), false);
  writeMemberHint(storage, true);
  assert.equal(values.get(LAST_MEMBER_STORAGE_KEY), 'true');
  assert.equal(hasSavedMemberHint(storage), true);
  writeMemberHint(storage, false);
  assert.equal(hasSavedMemberHint(storage), false);
});

test('unavailable storage does not block guests', () => {
  assert.equal(hasSavedMemberHint(null), false);
  const storage = { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); }, removeItem() { throw Error('blocked'); } };
  assert.equal(hasSavedMemberHint(storage), false);
  assert.doesNotThrow(() => writeMemberHint(storage, true));
  assert.doesNotThrow(() => writeMemberHint(storage, false));
});

test('a blocked browser localStorage getter does not prevent launch', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { get localStorage() { throw new Error('Storage access denied'); } },
  });
  try {
    assert.equal(hasSavedMemberHint(), false);
    assert.equal(shouldShowStartupGate(hasSavedMemberHint(), false), false);
    assert.doesNotThrow(() => writeMemberHint(undefined, true));
    assert.doesNotThrow(() => writeMemberHint(undefined, false));
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete globalThis.window;
  }
});

test('startup opens before member enrichment and public Back navigation does not persist preference', () => {
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const service = readFileSync(new URL('../services/authService.ts', import.meta.url), 'utf8');
  const observer = service.slice(service.indexOf('  onAuthStateChange:'));
  assert.doesNotMatch(observer, /await (?:readAdminClaim|loadKeyStorageMode|getUserApiKeyStatus)/);
  assert.match(observer, /writeMemberHint\(undefined, !!user && !user.isAnonymous\)/);
  assert.match(observer, /resetKeyStorageMode\(\);\s*callback\(null\)/);
  assert.match(service, /localStorage.removeItem\(PREFER_STUDIO_STORAGE_KEY\)/);
  assert.ok(app.indexOf("releaseGate('authenticated session')") < app.indexOf('authService.hydrateMemberSession'));
  const memberStartup = app.slice(app.indexOf("releaseGate('authenticated session')"), app.indexOf("releaseGate('guest session')"));
  assert.match(memberStartup, /window\.setTimeout\([\s\S]*const enrichment = await authService\.hydrateMemberSession\(hydratedUser\.id\);\s*if \(!active\) return;\s*const sessionUser = \{ \.\.\.hydratedUser, \.\.\.enrichment, preferences: \{ \.\.\.hydratedUser.preferences, \.\.\.enrichment.preferences \} \}/);
  assert.ok(memberStartup.indexOf('await authService.hydrateMemberSession') < memberStartup.indexOf('historyService.mergeLocalToRemote'));
  assert.match(memberStartup, /mergeLocalToRemote\(sessionUser\.id, sessionUser\.isAdmin === true\)/);
  assert.match(memberStartup, /getHistory\(sessionUser\)/);
  assert.doesNotMatch(memberStartup, /getHistory\(hydratedUser\)|mergeLocalToRemote\(hydratedUser/);
  const start = app.indexOf('!isKnownPath(pathname) ?');
  assert.ok(start >= 0);
  const publicRoutes = app.slice(start, app.indexOf(') : welcomeMode ?', start));
  assert.match(publicRoutes, /returnToStudio/);
  assert.doesNotMatch(publicRoutes, /enterStudioFromWelcome/);
  assert.doesNotMatch(app.slice(app.indexOf('const returnToStudio ='), app.indexOf('const enterStudioFromWelcome =')), /writePreferStudioFlag/);
});


test('stored Firebase members keep resolving after the splash timeout without starting guest auth', () => {
  const storedHint = (savedUser) => {
    const key = 'firebase:authUser:public-key:[DEFAULT]';
    return hasSavedMemberHint({ length: 1, key: () => key, getItem: name => name === key ? savedUser : null });
  };
  assert.equal(storedHint(JSON.stringify({ uid: 'member', isAnonymous: false })), true);
  assert.equal(storedHint(JSON.stringify({ uid: 'guest', isAnonymous: true })), false);
  assert.equal(storedHint('{malformed'), false);
  assert.equal(shouldResolveMemberSession(true, false), true);
  assert.equal(shouldShowStartupGate(true, true), false);
  assert.equal(shouldResolveMemberSession(true, true), false);
  assert.equal(shouldResolveMemberSession(false, false), false);
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  assert.match(app, /if \(!isAuthResolved \|\| isMemberResolving \|\| user \|\| welcomeMode \|\| startupIdentityPending\) return;/);
  const timeout = app.slice(app.indexOf('const timeoutId = window.setTimeout'), app.indexOf('const unsubscribe = authService.onAuthStateChange'));
  assert.match(timeout, /setIsMemberResolving\(shouldResolveMemberSession\(hasMemberHint, false\)\)/);
  assert.doesNotMatch(timeout, /setUser\(null\)/);
  assert.match(app, /setIsMemberResolving\(false\);\s*if \(restoredUser\)/);
});

test('anonymous session waits for slow auth restoration and preserves the restored member', async () => {
  const service = readFileSync(new URL('../services/authService.ts', import.meta.url), 'utf8');
  const body = service.match(/ensureAnonymousSession: async \(\): Promise<string> => \{([\s\S]*?)\n  \},/)[1];
  const run = new (Object.getPrototypeOf(async function () {}).constructor)('auth', 'startAnonymousSession', body);
  let finishRestoring;
  let anonymousCalls = 0;
  const auth = { currentUser: null, authStateReady: () => new Promise(resolve => { finishRestoring = resolve; }) };
  const startAnonymousSession = async () => { anonymousCalls++; return 'guest'; };
  const pending = run(auth, startAnonymousSession);
  await Promise.resolve();
  assert.equal(anonymousCalls, 0);
  auth.currentUser = { uid: 'returning-member', isAnonymous: false };
  finishRestoring();
  assert.equal(await pending, 'returning-member');
  assert.equal(anonymousCalls, 0);
  auth.currentUser = null;
  auth.authStateReady = async () => {};
  assert.equal(await run(auth, startAnonymousSession), 'guest');
  assert.equal(anonymousCalls, 1);
});

test('member hydration returns migrated key status and setup waits for it', async () => {
  const service = readFileSync(new URL('../services/authService.ts', import.meta.url), 'utf8');
  const body = service.slice(service.indexOf('    const member = auth.currentUser;', service.indexOf('  hydrateMemberSession:')), service.indexOf('\n  },', service.indexOf('  hydrateMemberSession:')));
  const run = new (Object.getPrototypeOf(async function () {}).constructor)('uid', 'auth', 'readAdminClaim', 'loadKeyStorageMode', 'getUserApiKeyStatus', 'recordSignIn', body);
  let completeMigration;
  let completeAdminClaim;
  let hydrationFinished = false;
  const status = { gemini: { configured: true } };
  const pending = run('member', { currentUser: { uid: 'member', isAnonymous: false } }, () => new Promise(resolve => { completeAdminClaim = resolve; }), async () => true, () => new Promise(resolve => { completeMigration = resolve; }), () => {});
  void pending.then(() => { hydrationFinished = true; });
  await Promise.resolve();
  await Promise.resolve();
  completeMigration(status);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hydrationFinished, false, 'history setup must wait for the real admin claim even when key migration is ready');
  completeAdminClaim(true);
  assert.deepEqual(await pending, { isAdmin: true, preferences: { apiKeyStatus: status, apiKeys: {}, geminiApiKey: undefined } });
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  assert.match(app, /preferences: \{ \.\.\.current.preferences, \.\.\.enrichment.preferences \}/);
  assert.match(app, /const needsSetup = !isMemberHydrating && \(user/);
});


test('legacy profile migration completes before the read, after the splash release', async () => {
  const service = readFileSync(new URL('../services/authService.ts', import.meta.url), 'utf8');
  const ensure = service.slice(service.indexOf('const ensureUserDocument ='), service.indexOf('  const fbUser =', service.indexOf('const ensureUserDocument =')));
  assert.doesNotMatch(ensure, /readAdminClaim/);
  const body = ensure.slice(ensure.indexOf('  const userRef ='));
  const run = new (Object.getPrototypeOf(async function () {}).constructor)('uid', 'doc', 'db', 'loadKeyStorageMode', 'getUserApiKeyStatus', 'getDoc', body.replace(' as Record<string, unknown>', ''));
  let finishMigration;
  let migrated = false;
  let reads = 0;
  const pending = run('member', () => ({}), {}, async () => true, () => new Promise(resolve => {
    finishMigration = () => { migrated = true; resolve({}); };
  }), async () => {
    assert.equal(migrated, true, 'rules deny legacy plaintext profiles before migration');
    reads++;
    return { exists: () => true, data: () => ({ name: 'Restored member' }) };
  });
  await Promise.resolve();
  assert.equal(reads, 0);
  finishMigration();
  assert.deepEqual(await pending, { name: 'Restored member' });
  assert.equal(reads, 1);
  const observer = service.slice(service.indexOf('  onAuthStateChange:'));
  assert.ok(observer.indexOf('onMemberIdentified?.()') < observer.indexOf('await ensureUserDocument'));
  assert.match(observer, /onMemberIdentified\?\.\(\);[\s\S]*await new Promise<void>\(resolve => window.setTimeout\(resolve, 0\)\);/);
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  assert.match(app, /setIsMemberResolving\(true\);\s*releaseGate\('member identified'\)/);
});

test('every auth retry refreshes the member hint before resolving the session', () => {
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const attempt = app.slice(app.indexOf('    const gateStartedAt ='), app.indexOf('    const releaseGate ='));
  assert.match(attempt, /const hasMemberHint = hasSavedMemberHint\(\);\s*setHasMemberHint\(hasMemberHint\);/);
  assert.ok(attempt.indexOf('hasSavedMemberHint()') < attempt.indexOf('shouldResolveMemberSession(hasMemberHint, false)'));
});

test('guest warning excludes members, resolution and dismissal and clears on success', async () => {
  const { shouldShowGuestCreditsIssue } = await import('../utils/startupGate.ts');
  const guest = { hasUser: false, memberIdentified: false, isMemberResolving: false, dismissed: false, issue: 'failed' };
  assert.equal(shouldShowGuestCreditsIssue(guest), true);
  for (const key of ['hasUser', 'memberIdentified', 'isMemberResolving', 'dismissed']) {
    assert.equal(shouldShowGuestCreditsIssue({ ...guest, [key]: true }), false, key);
  }
  assert.equal(shouldShowGuestCreditsIssue({ ...guest, issue: null }), false);
});

test('startup handles asynchronous recovery, retry, member hydration errors and late stale errors', async () => {
  const { transpile } = await import('typescript');
  const helpers = await import('../utils/startupGate.ts');
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const body = app.slice(app.indexOf('    let active = true;\n    let gateReleased = false;'), app.indexOf('\n  }, [authRetryNonce]);'));
  const compiled = transpile(body, { target: 9, module: 0 });
  const run = (hint = false, member = null, previous = {}) => {
    const state = { issue: null, dismissed: false, history: 'cloud', user: member, resolving: false, ...previous };
    let callbacks;
    let timeout;
    const bindings = {
      startupMemberRef: { current: false }, startupUserRef: { current: member },
      performance: { now: () => 0 }, console: { info() {}, error() {} }, authRetryNonce: 0,
      hasSavedMemberHint: () => hint, shouldResolveMemberSession: helpers.shouldResolveMemberSession,
      STARTUP_GATE_TIMEOUT_MS: 1500,
      window: { setTimeout: fn => { timeout = fn; return 1; }, clearTimeout() {} },
      setStartupIdentityPending: value => { state.pending = value; },
      setAccountRecoveryIssue: value => { state.recovery = value; },
      setAccountRecoveryDismissed: value => { state.accountDismissed = value; },
      setHasMemberHint() {}, setIsAuthResolved() {}, setIsMemberResolving(value) { state.resolving = value; }, setIsMemberHydrating() {}, setError() {},
      setStartupIssue: value => { state.issue = value; }, setStartupIssueDismissed: value => { state.dismissed = value; },
      setHistory: value => { state.history = value; }, setUser: value => { state.user = value; },
      historyService: { getFromLocal: () => 'local' },
      readToolbarSelection: () => null,
      authService: { onAuthStateChange: (...args) => { callbacks = args; return () => {}; } },
    };
    const cleanup = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
    return { state, callbacks, timeout: () => timeout(), cleanup, userRef: bindings.startupUserRef };
  };
  const guest = run();
  guest.timeout();
  assert.match(guest.state.issue, /saved session/);
  await Promise.resolve();
  guest.callbacks[0](null);
  assert.equal(guest.state.issue, null, 'delayed guest success clears timeout');
  guest.callbacks[1](Error('stale'));
  assert.equal(guest.state.issue, null, 'late error cannot undo success');
  guest.cleanup();
  const retry = run();
  retry.callbacks[1](Error('guest failure'));
  assert.ok(retry.state.issue, 'new failure after retry is visible');
  retry.callbacks[0](null);
  assert.equal(retry.state.issue, null, 'retry success clears warning');
  const dismissed = run();
  dismissed.callbacks[1](Error('guest failure'));
  dismissed.state.dismissed = true;
  dismissed.callbacks[1](Error('same attempt failure'));
  assert.equal(helpers.shouldShowGuestCreditsIssue({
    hasUser: false, memberIdentified: false, isMemberResolving: false,
    dismissed: dismissed.state.dismissed, issue: dismissed.state.issue,
  }), false, 'repeated errors in a dismissed attempt stay hidden');
  dismissed.cleanup();
  const nextAttempt = run(false, null, dismissed.state);
  assert.equal(nextAttempt.state.dismissed, false, 'retry resets dismissal');
  assert.equal(nextAttempt.state.issue, null, 'retry clears the previous issue immediately');
  const retiredState = { ...dismissed.state };
  dismissed.callbacks[1](Error('previous subscription failure'));
  dismissed.callbacks[0](null);
  assert.deepEqual(dismissed.state, retiredState, 'inactive success and error callbacks leave state unchanged');
  nextAttempt.callbacks[1](Error('new attempt failure'));
  assert.equal(helpers.shouldShowGuestCreditsIssue({
    hasUser: false, memberIdentified: false, isMemberResolving: false,
    dismissed: nextAttempt.state.dismissed, issue: nextAttempt.state.issue,
  }), true, 'a new failure after retry is visible again');
  nextAttempt.callbacks[0](null);
  assert.equal(nextAttempt.state.issue, null, 'asynchronous retry recovery clears the new issue');
  const recoveredMember = run();
  recoveredMember.callbacks[1](Error('guest observer failure'));
  recoveredMember.callbacks[0]({ id: 'mock-member', preferences: {} });
  assert.equal(recoveredMember.state.user.id, 'mock-member');
  assert.equal(recoveredMember.state.issue, null, 'a later member session clears the guest warning');
  const member = run(false, { id: 'member' });
  member.timeout();
  member.callbacks[1](Error('late observer error'));
  assert.equal(member.state.history, 'cloud');
  assert.equal(member.state.issue, null);
  assert.equal(member.state.recovery, null, 'timeout cannot retain recovery for a loaded member');
  member.callbacks[2]();
  member.callbacks[3](Error('late profile error after login'));
  assert.equal(member.state.recovery, null);
  assert.equal(member.state.resolving, false);
  assert.equal(member.state.pending, false);
  const identified = run();
  identified.callbacks[2]();
  identified.callbacks[3](Error('profile hydration failed'));
  identified.callbacks[1](Error('late observer error'));
  assert.equal(identified.state.issue, null);
  assert.equal(identified.state.history, 'cloud');
  assert.equal(identified.state.resolving, true, 'profile rejection keeps guest credit probes blocked');
  assert.equal(identified.state.pending, true);
  assert.match(identified.state.recovery, /profile could not be loaded/);
  const returning = run(true);
  returning.timeout();
  assert.equal(returning.state.history, 'cloud');
  assert.equal(returning.state.issue, null);
  assert.match(returning.state.recovery, /saved account session/);
  assert.equal(returning.state.pending, true, 'stale hints cannot start a guest probe');
  returning.callbacks[2]();
  assert.equal(returning.state.recovery, null, 'delayed member identification clears stale timeout recovery');
  assert.equal(returning.state.resolving, true, 'profile hydration still blocks guest credits');
  assert.equal(returning.state.pending, true, 'identity completion waits for the profile');
  returning.callbacks[3](Error('profile failed after delayed identification'));
  assert.match(returning.state.recovery, /profile could not be loaded/);
  const loggedIn = run(true);
  loggedIn.userRef.current = { id: 'mock-login' };
  loggedIn.timeout();
  assert.equal(loggedIn.state.recovery, null, 'login before the observer timeout cannot create hidden account recovery');
  assert.equal(loggedIn.state.history, 'cloud');
  const staleHint = run(true);
  staleHint.timeout();
  assert.match(staleHint.state.recovery, /saved account session/);
  staleHint.callbacks[1](Error('restoration failed'));
  assert.match(staleHint.state.recovery, /saved account session/);
  returning.callbacks[1](Error('restoration failed'));
  assert.match(returning.state.recovery, /profile could not be loaded/);
  returning.callbacks[0](null);
  assert.equal(returning.state.recovery, null);
  assert.equal(returning.state.pending, false, 'confirmed guest identity enables guest credits');
  const retried = run(true, null, identified.state);
  assert.equal(retried.state.recovery, null, 'retry clears account recovery');
  retried.callbacks[0]({ id: 'mock-member', preferences: {} });
  assert.equal(retried.state.pending, false);
  assert.equal(retried.state.recovery, null);
});

test('auth observer routes mocked member profile rejection separately from guest and observer errors', async () => {
  const { transpile } = await import('typescript');
  const service = readFileSync(new URL('../services/authService.ts', import.meta.url), 'utf8');
  const observer = service.slice(service.indexOf("    console.info('[Startup] Firebase Auth observer: subscribed');"), service.lastIndexOf('\n  }\n};'));
  let notify;
  let observerError;
  let identified = 0;
  let guestErrors = 0;
  let memberErrors = 0;
  const bindings = {
    console: { info() {}, error() {} }, auth: {},
    onAuthStateChanged: (_auth, next, error) => { notify = next; observerError = error; return () => {}; },
    writeMemberHint() {}, resetKeyStorageMode() {},
    onMemberIdentified: () => { identified++; },
    onMemberError: () => { memberErrors++; }, onError: () => { guestErrors++; },
    window: { setTimeout: resolve => { resolve(); return 0; } },
    performance: { now: () => 0 },
    ensureUserDocument: async () => { throw Error('mock profile failure'); },
    callback() {}, transformUser() {},
  };
  new Function(...Object.keys(bindings), transpile(observer, { target: 9, module: 0 }))(...Object.values(bindings));
  await notify({ uid: 'mock-member', isAnonymous: false });
  assert.equal(identified, 1);
  assert.equal(memberErrors, 1);
  assert.equal(guestErrors, 0);
  observerError(Error('mock observer failure'));
  assert.equal(guestErrors, 1);
  await notify(null);
  assert.equal(memberErrors, 1);
});

test('toolbar observer attaches after startup gate release and retry and disconnects on remount', async () => {
  const { transpile } = await import('typescript');
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const effect = app.slice(app.indexOf('    const sentinel = toolbarDockSentinelRef.current;'), app.indexOf('  // Reversible scroll-to-toggle'));
  assert.match(effect, /\[isStudioRoute, hasMemberHint, isAuthResolved, authRetryNonce, setToolbarCollapsed\]/);
  const start = app.lastIndexOf('  useEffect(() => {', app.indexOf('    const sentinel = toolbarDockSentinelRef.current;'));
  const body = app.slice(start + '  useEffect(() => {'.length, app.indexOf('\n  }, [', start));
  const observed = [];
  let disconnected = 0;
  const bindings = {
    isStudioRoute: true, hasMemberHint: true, isAuthResolved: false,
    shouldShowStartupGate, toolbarDockSentinelRef: { current: null },
    IntersectionObserver: class {
      observe(node) { observed.push(node); }
      disconnect() { disconnected++; }
    },
    cancelAnimationFrame() {},
  };
  const run = () => new Function(...Object.keys(bindings), transpile(body, { target: 9, module: 0 }))(...Object.values(bindings));
  assert.equal(run(), undefined, 'startup splash has no sentinel');
  bindings.isAuthResolved = true;
  bindings.toolbarDockSentinelRef.current = { id: 'mounted after startup' };
  const cleanup = run();
  assert.deepEqual(observed, [bindings.toolbarDockSentinelRef.current]);
  cleanup();
  bindings.isAuthResolved = false;
  bindings.toolbarDockSentinelRef.current = null;
  assert.equal(run(), undefined, 'retry unmounts the studio');
  bindings.isAuthResolved = true;
  bindings.toolbarDockSentinelRef.current = { id: 'mounted after retry' };
  run()();
  assert.equal(observed[1], bindings.toolbarDockSentinelRef.current);
  assert.equal(disconnected, 2);
});

test('keyboard and touch recover a docked toolbar at scroll zero without an intersection change', async () => {
  const { transpile } = await import('typescript');
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const start = app.indexOf('  useEffect(() => {', app.indexOf('  // Reversible scroll-to-toggle'));
  const body = app.slice(start + '  useEffect(() => {'.length, app.indexOf('\n  }, [', start));
  const listeners = new Map();
  let collapsed = true;
  let typing = false;
  const bindings = {
    Element: class { closest() { return null; } },
    document: { body: {}, documentElement: {} },
    isStudioRoute: true, isToolbarCollapsed: true,
    window: { getComputedStyle: () => ({ overflowY: 'auto' }), scrollY: 0, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) },
    toolbarUserPinnedRef: { current: null }, toolbarAutoUndockEnabledRef: { current: false },
    toolbarCollapseIgnoreUntilRef: { current: 0 }, isProgrammaticScrollRef: { current: false },
    isToolbarTextInputFocused: () => typing,
    setIsToolbarCollapsed: value => { collapsed = value; },
  };
  const cleanup = new Function(...Object.keys(bindings), transpile(body, { target: 9, module: 0 }))(...Object.values(bindings));
  assert.equal(typeof listeners.get('keydown'), 'function', 'Home must work even when scrollY stays zero');
  const target = new bindings.Element();
  const key = { key: 'Home', target, defaultPrevented: false };
  for (const name of ['Home', 'PageUp']) {
    collapsed = true;
    listeners.get('keydown')({ ...key, key: name });
    assert.equal(collapsed, false, name);
  }
  collapsed = true;
  listeners.get('keydown')({ ...key, key: 'ArrowUp' });
  assert.equal(collapsed, true, 'ArrowUp remains available for Mark cycling');
  typing = true;
  listeners.get('keydown')(key);
  assert.equal(collapsed, true, 'typing keeps its keyboard behavior');
  typing = false;
  bindings.toolbarUserPinnedRef.current = 'collapsed';
  listeners.get('keydown')(key);
  assert.equal(collapsed, true, 'explicit collapsed pin is respected');
  bindings.toolbarUserPinnedRef.current = null;
  bindings.isProgrammaticScrollRef.current = true;
  listeners.get('keydown')(key);
  assert.equal(collapsed, true, 'programmatic scrolling does not expand');
  bindings.isProgrammaticScrollRef.current = false;
  listeners.get('keydown')({ ...key, defaultPrevented: true });
  assert.equal(collapsed, true, 'handled keys do not expand');
  listeners.get('keydown')({ ...key, target: { closest: () => ({ tagName: 'SELECT' }) } });
  assert.equal(collapsed, true, 'form fields and dialogs keep their navigation keys');
  bindings.window.scrollY = 80;
  listeners.get('keydown')(key);
  assert.equal(collapsed, true, 'navigation below the top leaves docking alone');
  bindings.window.scrollY = 0;
  listeners.get('touchstart')({ target, touches: [{ clientY: 200 }] });
  listeners.get('touchmove')({ target, touches: [{ clientY: 160 }] });
  assert.equal(collapsed, true, 'scrolling down does not expand');
  listeners.get('touchstart')({ target, touches: [{ clientY: 200 }, { clientY: 220 }] });
  listeners.get('touchmove')({ target, touches: [{ clientY: 240 }] });
  assert.equal(collapsed, true, 'multiple touches do not expand');
  listeners.get('touchstart')({ target, touches: [{ clientY: 200 }] });
  listeners.get('touchmove')({ target, touches: [{ clientY: 240 }] });
  assert.equal(collapsed, false, 'downward finger movement restores options at page top');
  collapsed = true;
  bindings.toolbarAutoUndockEnabledRef.current = true;
  listeners.get('scroll')();
  assert.equal(collapsed, true, 'collapse height clamp cannot bypass the suppression window');
  listeners.get('keydown')(key);
  assert.equal(collapsed, false, 'explicit Home bypasses collapse suppression');
  collapsed = true;
  bindings.toolbarCollapseIgnoreUntilRef.current = 0;
  bindings.toolbarUserPinnedRef.current = null;
  listeners.get('scroll')();
  assert.equal(collapsed, false, 'returning to top also recovers without an intersection change');
  assert.equal(bindings.toolbarUserPinnedRef.current, null, 'passive recovery permits the next preview to dock');
  for (const role of ['dialog', 'menu', 'listbox', 'toolbar']) {
    collapsed = true;
    const overlay = new bindings.Element();
    overlay.closest = () => ({ role });
    listeners.get('touchstart')({ target: overlay, touches: [{ clientY: 200 }] });
    listeners.get('touchmove')({ target: overlay, touches: [{ clientY: 240 }] });
    assert.equal(collapsed, true, role + ' touch leaves background docked');
  }
  collapsed = true;
  const nested = new bindings.Element();
  nested.scrollHeight = 500;
  nested.clientHeight = 100;
  listeners.get('touchstart')({ target: nested, touches: [{ clientY: 200 }] });
  listeners.get('touchmove')({ target: nested, touches: [{ clientY: 240 }] });
  assert.equal(collapsed, true, 'nested scrolling leaves background docked');
  cleanup();
  assert.equal(listeners.size, 0, 'all recovery listeners are removed');
});

test('guest credit effect blocks unresolved identity, profile failure and in-flight member restoration', async () => {
  const { transpile } = await import('typescript');
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const guestGeneration = app.slice(app.indexOf('      if (!user) {\n        if (startupIdentityPending'), app.indexOf('        const guestModelCost'));
  assert.match(guestGeneration, /startupIdentityPending \|\| isMemberResolving \|\| startupMemberRef.current/);
  assert.match(guestGeneration, /throw new Error/);
  const start = app.indexOf('    if (!isAuthResolved || isMemberResolving');
  const body = app.slice(start, app.indexOf('\n  }, [', start));
  const compiled = transpile(body, { target: 9, module: 0 });
  let anonymousCalls = 0;
  let creditCalls = 0;
  let finish;
  const bindings = {
    isAuthResolved: true, isMemberResolving: false, user: null, welcomeMode: false,
    startupIdentityPending: true,
    startupMemberRef: { current: false }, startupUserRef: { current: null },
    authService: { ensureAnonymousSession: () => { anonymousCalls++; return new Promise(resolve => { finish = resolve; }); } },
    billingService: { getGuestCreditState: async () => { creditCalls++; return { balanceMilliCredits: 0 }; } },
    setGuestBalanceMilliCredits() {},
  };
  const run = () => new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
  run();
  assert.equal(anonymousCalls, 0, 'timeout and stale hints cannot start guest auth');
  bindings.startupIdentityPending = false;
  bindings.isMemberResolving = true;
  run();
  assert.equal(anonymousCalls, 0, 'profile rejection cannot start guest auth');
  bindings.isMemberResolving = false;
  const cleanup = run();
  bindings.startupMemberRef.current = true;
  finish('restored-member');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creditCalls, 0, 'member restoration during anonymous wait cannot probe guest credits');
  cleanup();
  bindings.startupMemberRef.current = false;
  run();
  finish('guest');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(creditCalls, 1, 'confirmed guests retain credit initialization');
});

test('Generate reports loading without a warning and restores dismissed real failures', () => {
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const generation = app.slice(app.indexOf('      if (!user) {\n        if (startupIdentityPending'), app.indexOf('        const guestModelCost'));
  assert.match(generation, /setStartupIssueDismissed\(false\)/);
  assert.match(generation, /setAccountRecoveryDismissed\(false\)/);
  assert.match(generation, /Use Try again/);
  const guard = generation.slice(generation.indexOf('        if (' ));
  const attempt = new Function('startupIdentityPending', 'isMemberResolving', 'startupMemberRef', 'accountRecoveryIssue', 'startupIssue', 'setStartupIssueDismissed', 'setAccountRecoveryDismissed', guard);
  for (const [pending, resolving, identified] of [[true, false, false], [true, true, true], [false, true, true]]) {
    const dismissals = [];
    assert.throws(() => attempt(pending, resolving, { current: identified }, null, null,
      value => dismissals.push(value), value => dismissals.push(value)), error => {
      assert.match(error.message, /still loading/);
      assert.doesNotMatch(error.message, /Try again/);
      return true;
    });
    assert.deepEqual(dismissals, [], 'loading does not invent a recovery warning');
  }
  for (const [accountIssue, guestIssue] of [['profile failed', null], [null, 'guest failed']]) {
    let guestDismissed = true;
    let accountDismissed = true;
    assert.throws(() => attempt(true, false, { current: false }, accountIssue, guestIssue,
      value => { guestDismissed = value; }, value => { accountDismissed = value; }), /Use Try again/);
    assert.equal(guestDismissed, false, 'Generate restores a dismissed guest warning');
    assert.equal(accountDismissed, false, 'Generate restores a dismissed account warning');
  }
});

test('logout observer ordering starts guest initialization only once and swallowed failure recovers', async () => {
  const { transpile } = await import('typescript');
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  const compile = body => transpile(body, { target: 9, module: 0 });
  const startup = compile(app.slice(app.indexOf('    let active = true;\n    let gateReleased = false;'), app.indexOf('\n  }, [authRetryNonce]);')));
  const guestStart = app.indexOf('    if (!isAuthResolved || isMemberResolving');
  const guest = compile(app.slice(guestStart, app.indexOf('\n  }, [', guestStart)));
  const logout = compile(app.slice(app.indexOf('  const handleLogout ='), app.indexOf('  // Grouped context')) + '\nreturn handleLogout();');
  const execute = (body, bindings) => new Function(...Object.keys(bindings), body)(...Object.values(bindings));

  for (const outcome of ['guest', 'member', 'retry']) {
    const state = { hasMemberHint: true, isAuthResolved: true, isMemberResolving: false, startupIdentityPending: false, user: { id: 'mock-member', preferences: {} } };
    let callbacks;
    let timeout;
    let finishLogout;
    let finishAnonymous;
    let anonymousCalls = 0;
    let signInCalls = 0;
    let retryNonce = 0;
    let recovery = null;
    let guestCleanup;
    let previousDeps;
    const bindings = {
      startupUserRef: { current: state.user }, startupMemberRef: { current: true },
      setStartupIdentityPending: value => { state.startupIdentityPending = value; },
      setIsAuthResolved: value => { state.isAuthResolved = value; },
      setIsMemberResolving: value => { state.isMemberResolving = value; },
      setUser: value => { state.user = value; },
      setAccountRecoveryIssue: value => { recovery = value; },
      setAuthRetryNonce: update => { retryNonce = update(retryNonce); },
      setAccountRecoveryDismissed() {}, setStartupIssue() {}, setStartupIssueDismissed() {},
      setHasMemberHint: value => { state.hasMemberHint = value; },
      setIsMemberHydrating() {}, setHistory() {}, setIsUserMenuOpen() {},
      readToolbarSelection: () => null,
      historyService: { getFromLocal: () => [] },
      performance: { now: () => 0 }, console: { info() {}, error() {}, warn() {} },
      hasSavedMemberHint: () => outcome !== 'guest', shouldResolveMemberSession,
      STARTUP_GATE_TIMEOUT_MS,
      window: { setTimeout: fn => { timeout = fn; return 1; }, clearTimeout() {} },
      authService: {
        onAuthStateChange: (...handlers) => { callbacks = handlers; return () => {}; },
        logout: () => new Promise(resolve => { finishLogout = resolve; }),
        ensureAnonymousSession: async () => {
          anonymousCalls++;
          await Promise.resolve();
          signInCalls++;
          return new Promise(resolve => { finishAnonymous = resolve; });
        },
      },
      billingService: { getGuestCreditState: async () => ({ balanceMilliCredits: 0 }) },
      setGuestBalanceMilliCredits() {},
    };
    const renderGuest = () => {
      bindings.startupUserRef.current = state.user;
      const deps = JSON.stringify([state.isAuthResolved, state.isMemberResolving, state.user?.id, state.startupIdentityPending]);
      if (deps === previousDeps) return;
      previousDeps = deps;
      guestCleanup?.();
      guestCleanup = execute(guest, { ...bindings, ...state, welcomeMode: false });
    };
    const startAttempt = () => execute(startup, { ...bindings, authRetryNonce: retryNonce });
    const oldCleanup = startAttempt();
    callbacks[0](state.user);
    renderGuest();
    assert.equal(state.isAuthResolved, true, 'the old subscription has already released its gate');

    const pendingLogout = execute(logout, bindings);
    renderGuest();
    assert.equal(shouldShowStartupGate(state.hasMemberHint, state.isAuthResolved), false, 'logout keeps the studio mounted while identity is blocked');
    if (outcome === 'guest') {
      callbacks[0](null);
      renderGuest();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(anonymousCalls, 0, 'old null observer cannot initialize a guest before the retry');
      assert.equal(state.isAuthResolved, false, 'the released old gate cannot reopen the logout gate');
      assert.equal(shouldShowStartupGate(state.hasMemberHint, state.isAuthResolved), false, 'the old null callback does not show the startup splash');
    }
    assert.equal(retryNonce, 0);
    finishLogout();
    await pendingLogout;
    assert.equal(retryNonce, 1, 'success and swallowed failure both start a fresh subscription');
    // React runs the earlier guest effect before the startup effect on this render.
    renderGuest();
    oldCleanup();
    const freshCleanup = startAttempt();
    renderGuest();
    if (outcome === 'guest') callbacks[0](null);
    else if (outcome === 'member') callbacks[0]({ id: 'mock-member', preferences: {} });
    else timeout();
    renderGuest();
    await new Promise(resolve => setImmediate(resolve));
    if (outcome === 'guest') {
      assert.equal(anonymousCalls, 1, 'successful logout initializes exactly one guest session');
      assert.equal(signInCalls, 1, 'only one mocked anonymous sign-in is in flight');
      finishAnonymous();
      await new Promise(resolve => setImmediate(resolve));
    } else {
      assert.equal(anonymousCalls, 0, 'swallowed failure cannot initialize an unconfirmed guest');
      assert.equal(signInCalls, 0);
      if (outcome === 'member') {
        assert.equal(state.user.id, 'mock-member', 'a failed logout can recover the existing member');
        assert.equal(recovery, null);
      } else {
        assert.match(recovery, /saved account session/, 'a missing observer exposes retry UI');
        assert.equal(state.startupIdentityPending, true);
      }
    }
    guestCleanup?.();
    freshCleanup();
  }
});

test('mock logout clears stale recovery and restarts bounded identity checking when sign-out fails silently', async () => {
  const { transpile } = await import('typescript');
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  assert.match(app, /accountRecoveryIssue && !user && !accountRecoveryDismissed/);
  const logout = app.slice(app.indexOf('  const handleLogout ='), app.indexOf('  // Grouped context'));
  assert.ok(logout.indexOf('setStartupIdentityPending(true)') < logout.indexOf('setUser(null)'));
  assert.match(logout, /startupUserRef.current = null;\s*startupMemberRef.current = false;/);
  const state = { recovery: 'stale account timeout', dismissed: true, pending: false, resolved: true, user: { id: 'mock-member' } };
  let mockLogoutCalls = 0;
  let finishLogout;
  let retryNonce = 0;
  const bindings = {
    startupUserRef: { current: state.user }, startupMemberRef: { current: true },
    setStartupIdentityPending: value => { state.pending = value; },
    setIsAuthResolved: value => { state.resolved = value; },
    setHasMemberHint() {},
    setAccountRecoveryIssue: value => { state.recovery = value; },
    setAccountRecoveryDismissed: value => { state.dismissed = value; },
    authService: { logout: () => {
      mockLogoutCalls++;
      // The service catches sign-out errors and resolves without an observer callback.
      return new Promise(resolve => { finishLogout = resolve; });
    } },
    setAuthRetryNonce: update => { retryNonce = update(retryNonce); },
    setUser: value => {
      assert.equal(state.recovery, null, 'stale warning is cleared before the avatar disappears');
      state.user = value;
    },
    setIsUserMenuOpen() {},
  };
  const pendingLogout = new Function(...Object.keys(bindings), transpile(logout + '\nreturn handleLogout();', { target: 9, module: 0 }))(...Object.values(bindings));
  assert.deepEqual(state, { recovery: null, dismissed: false, pending: true, resolved: false, user: null });
  assert.equal(bindings.startupUserRef.current, null);
  assert.equal(bindings.startupMemberRef.current, false);
  assert.equal(mockLogoutCalls, 1, 'only the local mock is invoked');
  assert.equal(retryNonce, 0, 'identity stays blocked until logout settles');
  finishLogout();
  await pendingLogout;
  assert.equal(retryNonce, 1, 'a swallowed sign-out failure restarts the bounded startup effect');

  const helpers = await import('../utils/startupGate.ts');
  const body = app.slice(app.indexOf('    let active = true;\n    let gateReleased = false;'), app.indexOf('\n  }, [authRetryNonce]);'));
  let timeout;
  const startupBindings = {
    ...bindings,
    performance: { now: () => 0 }, console: { info() {} }, authRetryNonce: retryNonce,
    hasSavedMemberHint: () => true, shouldResolveMemberSession: helpers.shouldResolveMemberSession,
    STARTUP_GATE_TIMEOUT_MS: 1500,
    window: { setTimeout: fn => { timeout = fn; return 1; }, clearTimeout() {} },
    setHasMemberHint() {}, setIsAuthResolved() {}, setIsMemberResolving() {},
    setStartupIssue() {}, setStartupIssueDismissed() {},
    authService: { onAuthStateChange: () => () => {} },
  };
  new Function(...Object.keys(startupBindings), transpile(body, { target: 9, module: 0 }))(...Object.values(startupBindings));
  timeout();
  assert.match(state.recovery, /saved account session/, 'missing observer callback exposes a usable retry warning');
  assert.equal(state.pending, true, 'unconfirmed identity still blocks guest initialization');
});
