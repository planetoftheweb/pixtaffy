import { isDeepStrictEqual } from 'node:util';

const own = (value, key) => Object.hasOwn(value || {}, key);
const legacyFields = ['apiKeys', 'geminiApiKey'];
const hasLegacy = data => legacyFields.some(key => own(data, key) || own(data?.preferences, key));
const blank = value => value == null || (typeof value === 'string' && !value.trim());
const validSlot = slot => /^[a-z0-9:._/-]{1,160}$/i.test(slot) && !['__proto__', 'constructor', 'prototype'].includes(slot);
function supportedLegacy(data) {
  return [data, data.preferences || {}].every(location => {
    if (!blank(location.geminiApiKey) && typeof location.geminiApiKey !== 'string') return false;
    const values = location.apiKeys;
    if (blank(values)) return true;
    if (typeof values !== 'object' || Array.isArray(values)) return false;
    return Object.entries(values).every(([slot, value]) => blank(value) || (validSlot(slot) && typeof value === 'string'));
  });
}
const same = (a, b) => a.exists === b.exists && isDeepStrictEqual(a.data(), b.data())
  && isDeepStrictEqual(a.updateTime, b.updateTime);

// Mirrors the deployed extraction order. The CLI injects the deployed extractor.
export function legacyKeys(data) {
  const prefs = data.preferences || {};
  const keys = Object.create(null);
  for (const values of [{ gemini: data.geminiApiKey }, data.apiKeys, { gemini: prefs.geminiApiKey }, prefs.apiKeys]) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
    for (const [slot, value] of Object.entries(values)) {
      if (/^[a-z0-9:._/-]{1,160}$/i.test(slot) && !['__proto__', 'constructor', 'prototype'].includes(slot) && typeof value === 'string' && value.trim()) keys[slot] = value.trim();
    }
  }
  return keys;
}

// Existing encrypted slots win, including when their decrypted value differs
// from legacy. They must still decrypt to a nonempty value before cleanup.
// A rerun verifies existing slots and returns already-encrypted without writes.
// Users with neither legacy fields nor encrypted slots return no-legacy.
// Cleanup of nonempty legacy slots is migrated, even if all envelopes existed.
// Blank legacy fields are empty-only-removed. Unsupported nonblank content is
// skipped-mixed. Decrypt failures are verify-failed; write or race failures error.
export function classifyUser(profileData = {}, storeData = {}, extract = legacyKeys) {
  if (!supportedLegacy(profileData)) return 'skipped-mixed';
  if (hasLegacy(profileData)) return Object.keys(extract(profileData)).length ? 'migrated' : 'empty-only-removed';
  return Object.keys(storeData.keys || {}).length ? 'already-encrypted' : 'no-legacy';
}

export async function migrateUser({ db, uid, secret, encryptKey, decryptKey, dryRun = false, legacyKeys: extract = legacyKeys, deleteField }) {
  try {
    const profileRef = db.doc(`users/${uid}`), storeRef = db.doc(`userApiKeys/${uid}`);
    // Transaction 1 persists missing slots only. Plaintext survives any failure.
    const plan = await db.runTransaction(async tx => {
      const [profile, store] = await Promise.all([tx.get(profileRef), tx.get(storeRef)]);
      const data = profile.data() || {}, stored = store.data() || {};
      const outcome = classifyUser(data, stored, extract);
      if (outcome === 'skipped-mixed') return { outcome };
      const legacy = extract(data), keys = { ...(stored.keys || {}) }, missing = [];
      for (const [slot, value] of Object.entries(legacy)) {
        if (!own(keys, slot)) {
          keys[slot] = encryptKey(value, secret, `${uid}:${slot}`);
          missing.push(slot);
        }
      }
      const expected = { ...stored, keys };
      if (missing.length && !dryRun) tx.set(storeRef, expected);
      return { profile, store, legacy, missing, expected, outcome };
    });
    if (plan.outcome === 'no-legacy') return plan.outcome;
    if (plan.outcome === 'skipped-mixed') return plan.outcome;
    // Read committed storage, never the transaction's uncommitted object.
    const persisted = dryRun ? plan.store : await storeRef.get();
    const stored = dryRun ? plan.expected : (persisted.data() || {});
    if (!dryRun && (plan.missing.length
      ? !isDeepStrictEqual(stored, plan.expected)
      : !same(persisted, plan.store))) return 'error';
    try {
      for (const [slot, envelope] of Object.entries(stored.keys || {})) {
        const value = decryptKey(envelope, secret, `${uid}:${slot}`);
        if (typeof value !== 'string' || !value.trim()
          || (plan.missing.includes(slot) && value !== plan.legacy[slot])) return 'verify-failed';
      }
    } catch { return 'verify-failed'; }
    if (dryRun || plan.outcome === 'already-encrypted') return plan.outcome;
    // Transaction 2 binds deletion to both the original profile and the exact
    // persisted envelopes just verified. Firestore retries recheck these guards.
    await db.runTransaction(async tx => {
      const [profile, store] = await Promise.all([tx.get(profileRef), tx.get(storeRef)]);
      if (!same(profile, plan.profile) || !same(store, persisted)) throw new Error('Concurrent change');
      tx.update(profileRef, {
        apiKeys: deleteField(), geminiApiKey: deleteField(),
        'preferences.apiKeys': deleteField(), 'preferences.geminiApiKey': deleteField(),
      });
    });
    return plan.outcome;
  } catch { return 'error'; }
}

const classes = new Set(['Error', 'TypeError', 'FirebaseError', 'GrpcError']);
const codes = new Set(['unknown', 'invalid-argument', 'failed-precondition', 'permission-denied', 'unavailable', 'aborted', 'internal', 'not-found', 'deadline-exceeded', 'resource-exhausted', 'unauthenticated']);
export function sanitizeError(err) {
  const name = classes.has(err?.name) ? err.name : 'unknown';
  const code = codes.has(err?.code) || (Number.isInteger(err?.code) && err.code >= 0 && err.code <= 16) ? err.code : 'unknown';
  return `Migration failed ${name} ${code}`;
}

export function parseArgs(args, env) {
  const projectIndex = args.indexOf('--project');
  const project = args[projectIndex + 1];
  if (projectIndex < 0 || !/^[a-z][a-z0-9-]{4,62}$/.test(project || '')
    || args.some((arg, i) => arg !== '--project' && arg !== '--dry-run' && arg !== '--non-interactive' && i !== projectIndex + 1)
    || args.filter(arg => arg === '--project').length !== 1) throw new Error('Invalid arguments');
  const host = env.FIRESTORE_EMULATOR_HOST;
  if (host && !/^(127\.0\.0\.1|localhost):[0-9]{1,5}$/.test(host)) throw new Error('Invalid emulator');
  if (host && !project.startsWith('demo-')) throw new Error('Invalid emulator project');
  if (!env.USER_API_KEYS_ENCRYPTION_KEY) throw new Error('Missing encryption configuration');
  return { project, secret: env.USER_API_KEYS_ENCRYPTION_KEY, dryRun: args.includes('--dry-run') };
}

export async function runMigration({ output, ...options }) {
  const stage = (await options.db.doc('config/featureFlags').get()).data()?.serverSideUserKeys?.stage;
  if (typeof stage !== 'number' || !Number.isFinite(stage) || stage < 2) throw new Error('Stage guard');
  let cursor, scanned = 0, migrated = 0;
  while (true) {
    let query = options.db.collection('users').orderBy('__name__').limit(200);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      scanned++;
      const outcome = await migrateUser({ ...options, uid: doc.id });
      output(`${doc.id} ${options.dryRun ? 'would-' : ''}${outcome}`);
      if (outcome === 'migrated') migrated++;
    }
    cursor = page.docs.at(-1);
  }
  output(`Summary scanned=${scanned} migrated=${migrated} dryRun=${!!options.dryRun}`);
}
