// Runs before `npm run worker:deploy`: refuses to deploy a Worker that would turn accounts off.
// wrangler.jsonc sets USER_DATA_KEY_REQUIRED=1, so without the USER_DATA_KEY secret every sign-in and sync answers
// 503. Lists secret NAMES only (never values). Set the secret first: `npx wrangler secret put USER_DATA_KEY`.
import { execSync } from 'node:child_process';

const REQUIRED_SECRETS = ['USER_DATA_KEY'];

let names;
try {
  const out = execSync('npx wrangler secret list --format json', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  names = new Set(JSON.parse(out.slice(out.indexOf('['))).map((s) => s.name));
} catch (err) {
  console.error(`Couldn't list the Worker's secrets (${err instanceof Error ? err.message : err}). Not deploying.`);
  process.exit(1);
}

const missing = REQUIRED_SECRETS.filter((n) => !names.has(n));
if (missing.length) {
  console.error(`The Worker is missing secret(s): ${missing.join(', ')}. Accounts would be off after this deploy.`);
  console.error('Set them first, e.g. `npx wrangler secret put USER_DATA_KEY` (see server/lib/userDataCrypto.ts). Not deploying.');
  process.exit(1);
}
console.log(`Worker secrets present: ${REQUIRED_SECRETS.join(', ')}`);
