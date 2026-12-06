import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const localHost = value => {
  const match = /^(127\.0\.0\.1|localhost):([0-9]{1,5})$/.exec(value || '');
  return !!match && Number(match[2]) > 0 && Number(match[2]) <= 65535;
};

// Validate before loading Admin, creating an app, or making any Auth call.
export function validateEmulators(env) {
  const project = env.GCLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT;
  if (!(project === 'brandoit' || /^demo-[a-z0-9-]+$/.test(project || ''))
    || !localHost(env.FIREBASE_AUTH_EMULATOR_HOST)
    || !localHost(env.FIRESTORE_EMULATOR_HOST)
    || !(localHost(env.FUNCTIONS_EMULATOR_HOST) || env.FUNCTIONS_EMULATOR === 'true')
    || (env.FUNCTIONS_EMULATOR_HOST && !localHost(env.FUNCTIONS_EMULATOR_HOST))) throw new Error('emulator-required');
  return project;
}

export async function runFunctional(env) {
  const projectId = validateEmulators(env);
  // Bind the SDKs explicitly even when an embedding caller supplies env.
  process.env.FIREBASE_AUTH_EMULATOR_HOST = env.FIREBASE_AUTH_EMULATOR_HOST;
  process.env.FIRESTORE_EMULATOR_HOST = env.FIRESTORE_EMULATOR_HOST;
  process.env.FUNCTIONS_EMULATOR = 'true';
  process.env.GCLOUD_PROJECT = projectId;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, ...args) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol)) throw new Error('nonlocal-refused');
    return originalFetch(input, ...args);
  };
  let app, auth, db, uid, previousFlags, flagsRead = false;
  let pass = 0;
  const check = value => { if (!value) throw new Error('check-failed'); pass++; };
  const reject = async (call, code, message) => {
    let rejected = false;
    try { await call(); } catch (err) { rejected = err?.code === code && (!message || err?.message === message); }
    check(rejected);
  };
  try {
    // .run proves custom requireAppCheck flag semantics only. It bypasses SDK
    // App Check token transport and verification, which this runner does not prove.
    const require = createRequire(new URL('../functions/package.json', import.meta.url));
    const { initializeApp } = require('firebase-admin/app');
    const { getAuth } = require('firebase-admin/auth');
    const { getFirestore } = require('firebase-admin/firestore');
    const secret = 'obviously-fake-emulator-encryption-secret';
    process.env.USER_API_KEYS_ENCRYPTION_KEY = secret;
    app = initializeApp({ projectId });
    auth = getAuth(app); db = getFirestore(app);
    const api = require('../functions/lib/userApiKeys.js');
    const flags = require('../functions/lib/featureFlags.js');
    const flagRef = db.doc('config/featureFlags');
    previousFlags = await flagRef.get(); flagsRead = true;
    const setFlags = async fields => {
      await flagRef.set({ serverSideUserKeys: { stage: 2 }, ...fields });
      flags.resetFeatureFlagCache();
    };
    uid = `functional-${randomBytes(12).toString('hex')}`;
    await auth.createUser({ uid });
    const customToken = await auth.createCustomToken(uid);
    const response = await fetch(`http://${env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=emulator`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    });
    check(response.ok);
    const token = await auth.verifyIdToken((await response.json()).idToken);
    check(token.uid === uid);
    const request = data => ({ auth: { uid, token }, data, app: { appId: 'emulator-fixture' } });
    const profile = db.doc(`users/${uid}`), store = db.doc(`userApiKeys/${uid}`);
    const dummy = 'obviously-fake-emulator-provider-value';
    await profile.set({ preferences: {} });
    await setFlags({});
    check((await api.setUserApiKey.run(request({ slot: 'gemini', key: dummy }))).gemini.hasKey === true);
    check((await api.getUserApiKeyStatus.run(request({}))).gemini.hasKey === true);
    const envelope = (await store.get()).data()?.keys?.gemini;
    check(!!envelope && api.decryptKey(envelope, secret, `${uid}:gemini`) === dummy);
    check(!JSON.stringify((await store.get()).data()).includes(dummy));
    check(!JSON.stringify((await profile.get()).data()).includes(dummy));
    check((await api.deleteUserApiKey.run(request({ slot: 'gemini' }))).gemini.hasKey === false);
    check((await api.getUserApiKeyStatus.run(request({}))).gemini.hasKey === false);
    await setFlags({ enforceAppCheckUserKeys: { stage: 2 } });
    for (const [handler, data] of [[api.setUserApiKey, { slot: 'gemini', key: dummy }], [api.getUserApiKeyStatus, {}], [api.deleteUserApiKey, { slot: 'gemini' }], [api.clearUserApiKeys, {}]]) {
      await reject(() => handler.run({ ...request(data), app: undefined }), 'failed-precondition', 'App Check required.');
      await handler.run(request(data)); pass++;
    }
    await setFlags({ enforceAppCheckUserKeys: { stage: 2 }, rateLimitUserKeys: { stage: 2 } });
    const counter = db.doc(`users/${uid}/private/rate-userkey-manage`);
    await counter.delete();
    // Keep all calls in one rate window without changing the real handler.
    const originalNow = Date.now, now = Date.now();
    Date.now = () => now;
    try {
      for (let i = 0; i < 30; i++) { await api.getUserApiKeyStatus.run(request({})); pass++; }
      await reject(() => api.getUserApiKeyStatus.run(request({})), 'resource-exhausted');
      check((await counter.get()).data()?.minuteCount === 30);
    } finally { Date.now = originalNow; }
    return pass;
  } finally {
    try {
      const cleanup = [];
      if (db && uid) {
        cleanup.push(db.doc(`users/${uid}/private/rate-userkey-manage`).delete(),
          db.doc(`userApiKeys/${uid}`).delete(), db.doc(`users/${uid}`).delete());
      }
      if (auth && uid) cleanup.push(auth.deleteUser(uid));
      if (flagsRead) {
        cleanup.push(previousFlags.exists ? db.doc('config/featureFlags').set(previousFlags.data())
          : db.doc('config/featureFlags').delete());
      }
      const results = await Promise.allSettled(cleanup);
      if (results.some(result => result.status === 'rejected')) throw new Error('cleanup-failed');
    } finally {
      globalThis.fetch = originalFetch;
      if (app) await app.delete();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Never expose assertion diagnostics, SDK errors, tokens, or dummy payloads.
  try { console.log(`pass=${await runFunctional(process.env)} fail=0 outcome=passed`); }
  catch { console.error('pass=0 fail=1 outcome=error'); process.exitCode = 1; }
}
