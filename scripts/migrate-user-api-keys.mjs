// Operator-only CLI. Build functions first. Never prints exception payloads.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runMigration, sanitizeError, parseArgs } from './lib/user-key-migration.mjs';

export async function main(args, env, load, output = console.log, failure = console.error) {
  try {
    const options = parseArgs(args, env);
    const dependencies = await load(options);
    await runMigration({ ...dependencies, ...options, output });
    return 0;
  } catch (err) {
    failure(sanitizeError(err));
    return 1;
  }
}

async function load({ project, secret }) {
  const require = createRequire(new URL('../functions/package.json', import.meta.url));
  const { initializeApp } = require('firebase-admin/app');
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');
  const { encryptKey, decryptKey, legacyKeys } = require('../functions/lib/userApiKeys.js');
  initializeApp({ projectId: project });
  return { db: getFirestore(), secret, encryptKey, decryptKey, legacyKeys, deleteField: () => FieldValue.delete() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env, load);
}
