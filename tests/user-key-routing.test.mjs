import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const app = read('App.tsx');
const wrappers = read('services/userApiKeyService.ts');
function load(path, dependencies = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(read(path), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { exports, require: name => {
      assert.ok(name in dependencies, `Unexpected dependency ${name}`);
      return dependencies[name];
    } });
  return exports;
}
const normalizer = load('functions/src/legacyModelNormalizer.ts');
const { getApiKeyForModelFromUser } = load('services/correctionAnalysisRouter.ts', {
  '../utils/legacyModelNormalizer': normalizer,
  './keyStorageMode': { serverKeysEnabled: () => true },
  '../constants': { OPENROUTER_MODEL_PREFIX: 'openrouter:' },
});

for (const [modelId, slot, wrapper, serverWrapper] of [
  ['gemini', 'gemini', 'generateGraphic', 'serverGenerateGraphic'],
  ['gemini-nano-banana-3', 'gemini', 'generateGraphic', 'serverGenerateGraphic'],
  ['openai-2.5', 'openai', 'generateOpenAIImage', 'serverGenerateOpenAIImage'],
  ['openrouter:google/gemini-nano-banana-3', 'openrouter', 'generateOpenRouterImage', 'serverGenerateOpenRouterImage'],
]) {
  for (const hasKey of [true, false]) {
    test(`${modelId}: ${hasKey ? 'own provider key uses generateWithUserKey and never credits' : 'no matching provider key uses platform credits'}`, async () => {
      const user = { preferences: { apiKeyStatus: {
        [slot]: { hasKey }, [slot === 'openai' ? 'gemini' : 'openai']: { hasKey: true },
      } } };
      const modelKey = getApiKeyForModelFromUser(user, modelId);
      assert.equal(modelKey, hasKey ? 'server-managed' : undefined);
      const decision = app.match(/const usePixTaffyCredits = (!modelKey && Boolean\(getSiteFundedMillicredits\(modelId, geminiImageSize\)\));/);
      assert.ok(decision, 'Exercise the actual studio credit decision');
      const useCredits = vm.runInNewContext(decision[1], { modelKey, modelId, geminiImageSize: '1K', getSiteFundedMillicredits: () => 100 });
      const calls = [];
      const billingService = { generateWithCredits: async () => calls.push('credits') };
      const service = load('services/userApiKeyService.ts', {
        './brandLockService': {}, './svgService': {}, './openRouterService': {},
        './openaiService': {}, './geminiService': {}, './firebase': { functions: {} },
        './keyStorageMode': { serverKeysEnabled: () => true },
        'firebase/functions': { httpsCallable: (_functions, name) => async payload => {
          assert.equal(name, 'generateWithUserKey');
          assert.equal(payload.model, modelId);
          assert.equal(payload.background, 'opaque');
          calls.push('user-key');
          return { data: { base64Data: 'aW1hZ2U=', mimeType: 'image/png' } };
        } },
      });
      const config = { aspectRatio: '16:9', prompt: 'synthetic illustration' };
      if (useCredits) await billingService.generateWithCredits();
      else if (slot === 'openai') await service.generateOpenAIImage(config.prompt, config, modelKey, { modelId, background: 'opaque' });
      else if (slot === 'openrouter') await service.generateOpenRouterImage(config.prompt, config, modelKey, { modelSlug: modelId.slice('openrouter:'.length), background: 'opaque' });
      else await service.generateGraphic(config, {}, modelKey, '', modelId, { background: 'opaque' });
      assert.deepEqual(calls, [hasKey ? 'user-key' : 'credits']);
      // Lock the connection from App's provider branches through the server wrappers.
      assert.match(app, /if \(usePixTaffyCredits\) \{[\s\S]*?billingService.generateWithCredits\(/);
      assert.ok(app.includes(`await ${wrapper}(`));
      assert.match(wrappers, new RegExp(`export const ${wrapper}:[^\\n]+serverKeysEnabled\\(\\) \\? ${serverWrapper}\\(\\.\\.\\.args\\)`));
      assert.match(wrappers, new RegExp(`const ${serverWrapper}[^\\n]*\\n?\\s*generateWithUserKey\\(`));
      assert.match(wrappers, /call<[^\n]+>\('generateWithUserKey', payload\)/);
    });
  }
}

test('creative routes select key for NB3-specific or shared Gemini status, else credits', () => {
  const routes = [...app.matchAll(/getApiKeyForModel\('gemini-nano-banana-3'\) \? 'key'(?: as const)? : 'credits'(?: as const)?/g)];
  assert.equal(routes.length, 4, 'Both creative handlers and both panels use key-first routing');
  for (const slot of ['gemini', 'gemini-nano-banana-3', 'openai']) {
    const user = { preferences: { apiKeyStatus: { [slot]: { hasKey: true } } } };
    for (const [expression] of routes) {
      const route = vm.runInNewContext(expression.replaceAll(' as const', ''), {
        getApiKeyForModel: model => getApiKeyForModelFromUser(user, model),
      });
      assert.equal(route, slot === 'openai' ? 'credits' : 'key');
    }
  }
  assert.equal(getApiKeyForModelFromUser(null, 'gemini-nano-banana-3'), undefined);
  assert.match(app, /const DEFAULT_MODEL_ID = 'openai-2.5'/);
});
