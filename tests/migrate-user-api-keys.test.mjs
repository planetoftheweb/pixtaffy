import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { migrateUser, classifyUser, legacyKeys, runMigration, parseArgs, sanitizeError } from '../scripts/lib/user-key-migration.mjs';
import { main } from '../scripts/migrate-user-api-keys.mjs';
import { validateEmulators } from '../scripts/user-keys-emulator-functional.mjs';

const secret = 'local-only-encryption-secret';
const dummy = 'local-only-provider-value';
const deleted = Symbol('delete');
const copy = value => value === undefined ? undefined : structuredClone(value);
function encryptKey(value, password, context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(password).digest(), iv);
  cipher.setAAD(Buffer.from(context));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'), keyVersion: 1, last4: value.slice(-4) };
}
function decryptKey(record, password, context) {
  if (record.keyVersion !== 1) throw new Error(dummy);
  const cipher = createDecipheriv('aes-256-gcm', createHash('sha256').update(password).digest(), Buffer.from(record.iv, 'base64'));
  cipher.setAAD(Buffer.from(context));
  cipher.setAuthTag(Buffer.from(record.authTag, 'base64'));
  return Buffer.concat([cipher.update(Buffer.from(record.ciphertext, 'base64')), cipher.final()]).toString('utf8');
}

class FakeDb {
  constructor(profile = { apiKeys: { gemini: dummy } }, store) {
    this.docs = new Map([['users/owner', copy(profile)], ['config/featureFlags', { serverSideUserKeys: { stage: 2 } }]]);
    if (store) this.docs.set('userApiKeys/owner', copy(store));
    this.versions = new Map(); this.events = []; this.writes = 0; this.transactions = 0;
  }
  snapshot(path) {
    const data = copy(this.docs.get(path));
    return { id: path.split('/').at(-1), exists: data !== undefined, updateTime: this.versions.get(path) || 0, data: () => copy(data) };
  }
  doc(path) {
    return { path, get: async () => {
      this.events.push(`read:${path}`);
      this.beforeRead?.(path);
      const result = this.snapshot(path);
      this.afterRead?.(path);
      return result;
    } };
  }
  mutate(path, data) { this.docs.set(path, copy(data)); this.versions.set(path, (this.versions.get(path) || 0) + 1); }
  collection() {
    let cursor;
    const query = { orderBy: () => query, limit: () => query, startAfter: doc => { cursor = doc.id; return query; }, get: async () => {
      const docs = [...this.docs.keys()].filter(path => path.startsWith('users/') && (!cursor || path.slice(6) > cursor)).sort().map(path => this.snapshot(path));
      return { empty: !docs.length, docs };
    } };
    return query;
  }
  async runTransaction(fn) {
    const number = ++this.transactions;
    this.beforeTransaction?.(number);
    const pending = [], reads = [];
    const tx = {
      get: async ref => { const snap = this.snapshot(ref.path); reads.push([ref.path, snap]); return snap; },
      set: (ref, data) => { if (this.fail === 'set') throw new Error(dummy); pending.push(['set', ref.path, data]); },
      update: (ref, data) => { if (this.fail === 'update') throw new Error(dummy); pending.push(['update', ref.path, data]); },
    };
    const result = await fn(tx);
    this.beforeCommit?.(number);
    if (pending.length && (this.fail === 'commit' || this.failCommit === number)) throw new Error(dummy);
    if (reads.some(([path, snap]) => snap.updateTime !== this.snapshot(path).updateTime)) throw new Error(dummy);
    for (const [op, path, values] of pending) {
      let data = copy(this.docs.get(path)) || {};
      if (op === 'set') data = copy(values);
      else for (const [field, value] of Object.entries(values)) {
        const parts = field.split('.'), leaf = parts.pop();
        let target = data;
        for (const part of parts) target = target[part] ||= {};
        if (value === deleted) delete target[leaf]; else target[leaf] = copy(value);
      }
      this.mutate(path, data); this.writes++; this.events.push(`${op}:${path}`);
    }
    return result;
  }
  state() { return JSON.stringify([...this.docs]); }
}
const options = db => ({ db, secret, encryptKey, decryptKey, legacyKeys, deleteField: () => deleted });
const migrate = (db, more = {}) => migrateUser({ ...options(db), uid: 'owner', ...more });
const plaintextKept = db => assert.ok(db.docs.get('users/owner').apiKeys?.gemini === dummy);

test('functional runner refuses absent or remote emulator configuration before Firebase loads', () => {
  for (const project of ['demo-pixtaffy', 'brandoit']) {
    const valid = { GCLOUD_PROJECT: project, FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FUNCTIONS_EMULATOR: 'true' };
    assert.ok(validateEmulators(valid) === project);
    for (const field of Object.keys(valid)) {
      const missing = { ...valid }; delete missing[field];
      assert.throws(() => validateEmulators(missing));
      assert.throws(() => validateEmulators({ ...valid, [field]: 'remote:1234' }));
    }
    assert.throws(() => validateEmulators({ ...valid, FUNCTIONS_EMULATOR_HOST: 'remote:5001' }));
    assert.ok(validateEmulators({ ...valid, FUNCTIONS_EMULATOR: undefined, FUNCTIONS_EMULATOR_HOST: 'localhost:5001' }) === project);
    assert.ok(validateEmulators({ ...valid, FUNCTIONS_EMULATOR_HOST: '127.0.0.1:5001' }) === project);
    for (const field of ['FIREBASE_AUTH_EMULATOR_HOST', 'FIRESTORE_EMULATOR_HOST', 'FUNCTIONS_EMULATOR_HOST']) {
      for (const host of ['localhost:0', '127.0.0.1:65536', 'localhost', 'https://localhost:5001', 'remote:5001']) {
        assert.throws(() => validateEmulators({ ...valid, [field]: host }));
      }
    }
    assert.throws(() => validateEmulators({ ...valid, GCLOUD_PROJECT: 'other-project' }));
  }
});

test('every scanned UID receives exactly one outcome including no legacy and empty stores', async () => {
  const db = new FakeDb();
  db.docs.set('users/empty', {});
  db.docs.set('users/empty-store', {});
  db.docs.set('userApiKeys/empty-store', { keys: {} });
  const lines = [];
  await runMigration({ ...options(db), output: line => lines.push(line) });
  assert.ok(isDeepStrictEqual(lines, [
    'empty no-legacy', 'empty-store no-legacy', 'owner migrated',
    'Summary scanned=3 migrated=1 dryRun=false',
  ]));
});

test('non-interactive argument is inert and never bypasses the stage guard', async () => {
  const env = { USER_API_KEYS_ENCRYPTION_KEY: secret };
  for (const dry of [[], ['--dry-run']]) {
    const args = ['--project', 'live-project', ...dry];
    assert.ok(isDeepStrictEqual(parseArgs(args, env), parseArgs([...args, '--non-interactive'], env)));
  }
  const db = new FakeDb(); db.docs.set('config/featureFlags', { serverSideUserKeys: { stage: 1 } });
  const lines = [];
  assert.equal(await main(['--project', 'live-project', '--non-interactive'], env,
    async () => options(db), line => lines.push(line), line => lines.push(line)), 1);
  assert.ok(db.writes === 0 && isDeepStrictEqual(lines, ['Migration failed Error unknown']));
});

test('plaintext migration persists then rereads and decrypts before profile deletion', async () => {
  const db = new FakeDb();
  assert.equal(await migrate(db, { decryptKey: (...args) => { db.events.push('decrypt'); return decryptKey(...args); } }), 'migrated');
  assert.ok(!('apiKeys' in db.docs.get('users/owner')));
  assert.ok(decryptKey(db.docs.get('userApiKeys/owner').keys.gemini, secret, 'owner:gemini') === dummy);
  assert.ok(isDeepStrictEqual(db.events, ['set:userApiKeys/owner', 'read:userApiKeys/owner', 'decrypt', 'update:users/owner']));
});

test('second full run makes zero changes and counts no migrated users', async () => {
  const db = new FakeDb(); db.docs.set('users/empty', {});
  await runMigration({ ...options(db), output: () => {} });
  const before = db.state(), writes = db.writes, lines = [];
  await runMigration({ ...options(db), output: line => lines.push(line) });
  assert.ok(db.state() === before && db.writes === writes);
  assert.ok(isDeepStrictEqual(lines.slice(0, -1), ['empty no-legacy', 'owner already-encrypted']));
  assert.ok(lines.at(-1) === 'Summary scanned=2 migrated=0 dryRun=false');
});

test('empty-only cleanup creates no encrypted store', async () => {
  const db = new FakeDb({ apiKeys: { gemini: ' ' }, geminiApiKey: '', preferences: { apiKeys: {}, geminiApiKey: ' ' } });
  assert.equal(await migrate(db), 'empty-only-removed');
  assert.ok(!db.docs.has('userApiKeys/owner') && !('apiKeys' in db.docs.get('users/owner')));
});

test('unsupported nonempty legacy content is skipped without deletion or writes', async () => {
  const db = new FakeDb({ apiKeys: { 'invalid slot': dummy } });
  const before = db.state();
  assert.equal(await migrate(db), 'skipped-mixed');
  assert.ok(db.state() === before && db.writes === 0);
});

test('valid mixed state keeps existing envelope authoritative and verifies before deletion', async () => {
  const envelope = encryptKey('different-local-value', secret, 'owner:gemini');
  const db = new FakeDb(undefined, { keys: { gemini: envelope } });
  let verified = false;
  db.beforeTransaction = number => { if (number === 2) assert.ok(verified); };
  assert.equal(await migrate(db, { decryptKey: (...args) => { verified = true; return decryptKey(...args); } }), 'migrated');
  assert.ok(isDeepStrictEqual(envelope, db.docs.get('userApiKeys/owner').keys.gemini));
  assert.ok(!db.events.includes('set:userApiKeys/owner'));
});

for (const defect of ['tag', 'version', 'missing', 'context']) test(`invalid existing envelope ${defect} retains plaintext`, async () => {
  const envelope = encryptKey(dummy, secret, defect === 'context' ? 'other:gemini' : 'owner:gemini');
  if (defect === 'tag') envelope.authTag = Buffer.alloc(16).toString('base64');
  if (defect === 'version') envelope.keyVersion = 2;
  if (defect === 'missing') delete envelope.iv;
  const db = new FakeDb(undefined, { keys: { gemini: envelope } }), before = db.state();
  assert.equal(await migrate(db), 'verify-failed');
  plaintextKept(db); assert.ok(db.state() === before && db.writes === 0);
});

for (const result of ['throws', 'empty', 'different']) test(`new envelope verification ${result} retains plaintext`, async () => {
  const db = new FakeDb();
  assert.equal(await migrate(db, { decryptKey: () => { if (result === 'throws') throw new Error(dummy); return result === 'empty' ? '' : 'different'; } }), 'verify-failed');
  plaintextKept(db);
});

for (const failure of ['set', 'update', 'commit', 'cleanup-commit']) test(`transaction failure ${failure} retains plaintext and loop continues`, async () => {
  const db = new FakeDb();
  db.docs.set('users/next', { apiKeys: { gemini: dummy } });
  if (failure === 'cleanup-commit') db.failCommit = 2; else db.fail = failure;
  // Fail only the first UID, then allow the next UID to migrate.
  const lines = [];
  await runMigration({ ...options(db), output: line => { lines.push(line); if (line === 'next error') { db.fail = undefined; db.failCommit = undefined; } } });
  // Alphabetic pagination visits next first.
  assert.ok(lines.includes('next error') && lines.includes('owner migrated'));
  assert.ok(db.docs.get('users/next').apiKeys.gemini === dummy);
});

for (const change of ['profile', 'store', 'precondition']) test(`concurrent ${change} edit keeps plaintext without overwriting store`, async () => {
  const db = new FakeDb();
  let concurrentStore;
  if (change === 'precondition') db.beforeCommit = number => { if (number === 2) db.mutate('users/owner', db.docs.get('users/owner')); };
  else db.beforeTransaction = number => {
    if (number !== 2) return;
    if (change === 'profile') db.mutate('users/owner', { ...db.docs.get('users/owner'), changed: true });
    else { concurrentStore = { keys: { gemini: encryptKey('concurrent-local-value', secret, 'owner:gemini') } }; db.mutate('userApiKeys/owner', concurrentStore); }
  };
  assert.equal(await migrate(db), 'error'); plaintextKept(db);
  if (concurrentStore) assert.ok(isDeepStrictEqual(concurrentStore, db.docs.get('userApiKeys/owner')));
});

test('persisted store corruption between write and verification keeps plaintext', async () => {
  const db = new FakeDb();
  db.beforeRead = path => { if (path === 'userApiKeys/owner') db.mutate(path, { keys: {} }); };
  assert.equal(await migrate(db), 'error'); plaintextKept(db);
});

test('dry run predicts outcomes with would prefix and records zero writes', async () => {
  const db = new FakeDb();
  db.docs.set('users/empty', {});
  db.docs.set('users/empty-store', {});
  db.docs.set('userApiKeys/empty-store', { keys: {} });
  db.docs.set('users/blank', { geminiApiKey: '' });
  db.docs.set('users/existing', {});
  db.docs.set('userApiKeys/existing', { keys: { gemini: encryptKey(dummy, secret, 'existing:gemini') } });
  db.docs.set('users/invalid', { geminiApiKey: dummy });
  db.docs.set('userApiKeys/invalid', { keys: { gemini: {} } });
  const before = db.state(), lines = [];
  await runMigration({ ...options(db), dryRun: true, output: line => lines.push(line) });
  assert.ok(db.writes === 0 && db.state() === before);
  assert.ok(isDeepStrictEqual(lines, [
    'blank would-empty-only-removed', 'empty would-no-legacy', 'empty-store would-no-legacy',
    'existing would-already-encrypted', 'invalid would-verify-failed', 'owner would-migrated',
    'Summary scanned=6 migrated=1 dryRun=true',
  ]));
});

test('top-level failure returns nonzero with fixed sanitized output', async () => {
  const db = new FakeDb(); db.beforeRead = () => { throw new Error(dummy); };
  const lines = [];
  const exit = await main(['--project', 'demo-pixtaffy'], { USER_API_KEYS_ENCRYPTION_KEY: secret }, async () => options(db), line => lines.push(line), line => lines.push(line));
  assert.ok(exit === 1 && isDeepStrictEqual(lines, ['Migration failed Error unknown']));
  assert.ok(sanitizeError({ name: dummy, code: dummy, message: dummy }) === 'Migration failed unknown unknown');
  assert.ok(sanitizeError({ name: 'FirebaseError', code: 'aborted' }) === 'Migration failed FirebaseError aborted');
});

test('stage guard refuses stages zero and one and force cannot bypass live guard', async () => {
  for (const stage of [0, 1, '2', null]) {
    const db = new FakeDb(); db.docs.set('config/featureFlags', { serverSideUserKeys: { stage } });
    const lines = [];
    assert.equal(await main(['--project', 'live-project'], { USER_API_KEYS_ENCRYPTION_KEY: secret }, async () => options(db), line => lines.push(line), line => lines.push(line)), 1);
    assert.ok(db.writes === 0 && lines.length === 1);
  }
  assert.throws(() => parseArgs(['--project', 'live-project', '--force-before-stage-2'], { USER_API_KEYS_ENCRYPTION_KEY: secret }));
  assert.throws(() => parseArgs(['--project', 'live-project'], { FIRESTORE_EMULATOR_HOST: 'remote:8080', USER_API_KEYS_ENCRYPTION_KEY: secret }));
});

test('stdout and stderr across success and failures contain outcomes only and no material', async () => {
  const lines = [], envelope = encryptKey(dummy, secret, 'owner:gemini');
  for (const mode of ['normal', 'mixed', 'invalid', 'write', 'decrypt', 'blank', 'dry', 'empty', 'dry-empty']) {
    const db = new FakeDb(mode === 'blank' ? { geminiApiKey: '' } : undefined, ['mixed', 'invalid'].includes(mode) ? { keys: { gemini: mode === 'mixed' ? envelope : {} } } : undefined);
    if (mode === 'empty' || mode === 'dry-empty') db.docs.set('users/owner', {});
    if (mode === 'write') db.fail = 'set';
    await runMigration({ ...options(db), dryRun: mode === 'dry' || mode === 'dry-empty', ...(mode === 'decrypt' ? { decryptKey: () => { throw new Error(dummy); } } : {}), output: line => lines.push(line) });
  }
  lines.push(sanitizeError(new Error(dummy)));
  const output = lines.join('\n');
  for (const material of [dummy, dummy.slice(-4), ...Object.values(envelope).filter(value => typeof value === 'string')]) assert.ok(!output.includes(material));
  assert.ok(lines.every(line => /^\S+ (would-)?(migrated|already-encrypted|no-legacy|empty-only-removed|verify-failed|skipped-mixed|error)$/.test(line) || /^Summary scanned=\d+ migrated=\d+ dryRun=(true|false)$/.test(line) || line === 'Migration failed Error unknown'));
});

test('classification and injected extractor preserve all legacy field locations', async () => {
  const profile = { geminiApiKey: 'old', apiKeys: { gemini: 'older' }, preferences: { geminiApiKey: 'new', apiKeys: { gemini: dummy } } };
  assert.ok(legacyKeys(profile).gemini === dummy && classifyUser({}, {}) === 'no-legacy');
  const db = new FakeDb(profile); let used = false;
  assert.equal(await migrate(db, { legacyKeys: data => { used = true; return legacyKeys(data); } }), 'migrated');
  assert.ok(used && !('geminiApiKey' in db.docs.get('users/owner').preferences));
});
