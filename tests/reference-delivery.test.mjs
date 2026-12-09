import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { isOwnedStoredGeneration, cacheStoredGeneration } from '../services/referenceDelivery.ts';
const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const storagePath = 'users/owner/history/server-job/server-image.png';
const image = { imageUrl: `https://firebasestorage.googleapis.com/v0/b/test/o/${encodeURIComponent(storagePath)}?alt=media&token=synthetic`, storagePath, mimeType: 'image/png', hasAlpha: true };

test('saved-key client omits references with Brand Lock off, opts in with empty lock and maps both reply protocols', async () => {
  const source = read('services/userApiKeyService.ts');
  const fragment = source.slice(source.indexOf('export async function generateWithUserKey('), source.indexOf('const source = async'));
  const exports = {}, payloads = [];
  let reply = { base64Data: 'YQ==', mimeType: 'image/png' };
  vm.runInNewContext(ts.transpileModule(fragment, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, call: async (name, payload) => { assert.equal(name, 'generateWithUserKey'); payloads.push(JSON.parse(JSON.stringify(payload))); return reply; },
    appendBrandLock: text => text, assertBrandInputBudget() {},
  });
  for (const sourceImage of [undefined, { base64Data: 'Yg==', mimeType: 'image/png' }]) {
    const payload = { model: 'gemini-nano-banana-3', prompt: 'Synthetic', ...(sourceImage ? { image: sourceImage, action: 'refine' } : {}) };
    const legacy = await exports.generateWithUserKey(payload);
    assert.equal(legacy.imageUrl, 'data:image/png;base64,YQ==');
    assert.deepEqual(payloads.at(-1), payload); assert.equal('references' in payloads.at(-1), false);
    reply = image;
    const stored = await exports.generateWithUserKey({ ...payload, brandLock: { references: [] } });
    assert.deepEqual(payloads.at(-1).references, []);
    assert.equal(stored.imageUrl, image.imageUrl); assert.ok(isOwnedStoredGeneration(stored, 'owner'));
    reply = { base64Data: 'YQ==', mimeType: 'image/png' };
  }
});

test('normal generation accepts only the authenticated owner Storage URL and rejects path or origin substitution', () => {
  assert.ok(isOwnedStoredGeneration(image, 'owner'));
  for (const result of [{ ...image, storagePath: 'users/stranger/history/image.png' }, { ...image, imageUrl: image.imageUrl.replace('googleapis.com', 'googleapis.com.evil.invalid') }, { ...image, imageUrl: 'data:image/png;base64,YQ==' }, { ...image, imageUrl: 'https://example.com/image.png' }]) assert.equal(isOwnedStoredGeneration(result, 'owner'), false);
  assert.equal(isOwnedStoredGeneration(image, 'stranger'), false);
  assert.equal(isOwnedStoredGeneration(image, undefined), false);
});

test('actual history version builder keeps a URL-only PNG and alpha before a failed cache download', async () => {
  const source = read('services/historyService.ts');
  const fragment = source.slice(source.indexOf('export const createVersionFromImage ='), source.indexOf('export const createGeneration ='));
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fragment, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, toMarkLabel: n => `Mark ${n}`, convertToWebP: () => { throw Error('URL-only PNG must never be recompressed'); },
  });
  const version = await exports.createVersionFromImage(image, 1, 'generation', undefined, undefined, '1:1', 'gemini-nano-banana-3');
  const durable = JSON.parse(JSON.stringify(version));
  assert.equal(durable.imageStoragePath, storagePath); assert.equal(durable.imageUrl, image.imageUrl);
  assert.equal(durable.hasAlpha, true); assert.equal(durable.imageData, '');
  let downloads = 0, caches = 0;
  await cacheStoredGeneration(image, 'generation', version.id, async () => { caches++; }, async () => {
    downloads++; assert.equal(durable.imageStoragePath, storagePath); throw Error('VPN blocks download');
  });
  assert.equal(downloads, 1); assert.equal(caches, 0); assert.equal(durable.imageUrl, image.imageUrl);
  await cacheStoredGeneration(image, 'generation', version.id, async () => { caches++; throw Error('IDB unavailable'); }, async () => new Response('synthetic'));
  assert.equal(caches, 1); assert.equal(durable.imageStoragePath, storagePath);
});

test('App persists first and subsequent URL versions before best-effort cache; history reload and deletion retain ownership', () => {
  const app = read('App.tsx');
  assert.match(app, /base64Data\.length > 100\) \|\| isOwnedStoredGeneration\(result, runUser\?\.id\)/);
  assert.match(app, /await historyService\.saveGeneration\(runUser, generation\);\s*await cacheStoredGeneration\(result, generation.id, generation.versions\[0\].id/);
  assert.match(app, /await historyService\.updateGeneration\(runUser, updated\);\s*await cacheStoredGeneration\(result, updated.id, newVersion.id/);
  const history = read('services/historyService.ts');
  assert.match(history, /imageStoragePath: version.imageStoragePath/);
  assert.match(history, /if \(!version.imageData\) \{\s*return version;/);
  assert.match(history, /deleteGenerationImages/);
  assert.match(read('services/userApiKeyService.ts'), /imageUrl: result.storagePath \? result.imageUrl/);
});

test('history cleanup deletes only owner-matching stored version objects after reload', async () => {
  const source = read('services/historyService.ts');
  const fragment = source.slice(source.indexOf('export async function deleteStoredVersionImages'), source.indexOf('export const createVersionFromImage'));
  const deleted = [], exports = {};
  vm.runInNewContext(ts.transpileModule(fragment, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, console: { warn() {} }, require: name => {
      if (name === 'firebase/storage') return { ref: (_storage, path) => path, deleteObject: async path => deleted.push(path) };
      if (name === './firebase') return { storage: {} };
      if (name === './referenceDelivery') return { isOwnedStoredGeneration };
      throw Error(`Unexpected module ${name}`);
    },
  });
  const version = { imageUrl: image.imageUrl, imageStoragePath: storagePath, mimeType: 'image/png' };
  await exports.deleteStoredVersionImages('owner', JSON.parse(JSON.stringify([version, { ...version, imageStoragePath: 'users/stranger/history/private.png' }])));
  assert.deepEqual(deleted, [storagePath]);
  deleted.length = 0; await exports.deleteStoredVersionImages('stranger', [version]); assert.deepEqual(deleted, []);
});
