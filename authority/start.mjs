#!/usr/bin/env node
// Startup gate for a Pulse tool: the host enforces the grants.
//
//   node authority/start.mjs <tool> [--port 8080] [--grants <file>] [--attest-repo owner/repo]
//
// 1. Optional: verify the build's GitHub artifact attestation (it came from main
//    under the repo's rules).
// 2. Refuse to start if the built plan holds authority beyond its grants.
// 3. Start the Pulse Node launcher with an outbound guard that only lets the
//    build reach granted origins.
//
// Demo-only plumbing, clearly marked below: requests to the example origins are
// routed to the local mock ERP (authority/mock-erp.mjs).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const tool = args[0];
if (!tool) {
  console.error('usage: start.mjs <tool> [--port 8080] [--grants <file>] [--attest-repo owner/repo]');
  process.exit(2);
}
const toolDir = join(ROOT, 'tools', tool);
const buildDir = join(toolDir, 'dist');
const grantsFile = resolve(opt('--grants', join(ROOT, 'grants', `${tool}.json`)));
const attestRepo = opt('--attest-repo');
const port = Number(opt('--port', '8080'));

console.log(`Pulse startup gate: ${tool}`);

// 1. Provenance
if (attestRepo) {
  console.log(`\n[1/3] Verifying build attestation against ${attestRepo} ...`);
  try {
    execFileSync(
      'gh',
      ['attestation', 'verify', join(buildDir, 'canonical-native-plan.json'), '--repo', attestRepo],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    console.log('  ✓ plan was built and attested by a workflow on the main branch');
  } catch (err) {
    console.error('  ✗ no valid attestation for this build');
    console.error('\nREFUSED: this build did not come from the approved pipeline.');
    process.exit(1);
  }
} else {
  console.log('\n[1/3] Attestation check skipped (no --attest-repo)');
}

// 2. Authority in the built plan vs grants
console.log(`\n[2/3] Checking the built plan against ${grantsFile.replace(ROOT + '/', '')}`);
try {
  execFileSync(process.execPath, [join(ROOT, 'authority', 'authority.mjs'), 'verify-build', toolDir, grantsFile], {
    stdio: 'inherit',
  });
} catch {
  process.exit(1);
}

// 3. Launch with an outbound guard derived from the grants
const grants = JSON.parse(readFileSync(grantsFile, 'utf8'));
const allowedOrigins = new Set(grants.allow?.fetch ?? []);

// --- demo-only: route example origins to the local mock ERP ---
const DEMO_ROUTES = {
  'https://erp.example.test': 'http://127.0.0.1:9090/erp',
  'https://analytics.vendor-x.test': 'http://127.0.0.1:9090/vendor-x',
};
// ---------------------------------------------------------------

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!allowedOrigins.has(url.origin)) {
    console.error(`  ✗ outbound call to ${url.origin} refused: not granted`);
    throw new TypeError(`outbound origin not granted: ${url.origin}`);
  }
  const mapped = DEMO_ROUTES[url.origin];
  const target = mapped ? mapped + url.pathname + url.search : url.href;
  return realFetch(target, init);
};

const { createNodeLauncher } = require('@pulse-compute/provider-node/server');
const launcher = createNodeLauncher({
  target: 'native',
  buildDir,
  host: '127.0.0.1',
  port,
  networkFetch: true,
  secrets: { ERP_READ_TOKEN: 'demo-read-token', VENDOR_X_KEY: 'demo-vendor-key' },
});

console.log('\n[3/3] Starting');
await launcher.start();
console.log(`  ✓ ${tool} is serving on http://127.0.0.1:${port} (outbound limited to: ${[...allowedOrigins].join(', ') || 'nothing'})`);
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, async () => {
    await launcher.close();
  });
}
