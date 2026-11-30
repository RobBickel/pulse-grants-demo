#!/usr/bin/env node
// Pulse authority: the code asks, the pull request grants, the host enforces.
//
//   node authority/authority.mjs check [--base <git-ref>] [--report <file>]
//       Derive each tool's authority from its code (pulse inspect), compare it
//       with grants/<tool>.json, and write a Markdown capability report.
//       Exit 1 if any tool asks for authority that is not granted.
//
//   node authority/authority.mjs verify-build <tool-dir> <grants-file>
//       Read the built plan (dist/canonical-native-plan.json) and refuse if it
//       holds authority beyond the grants file. Used by the startup gate.
//
// No dependencies beyond Node and the project's own Pulse CLI.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const PULSE = join(ROOT, 'node_modules', '.bin', 'pulse');

// Capability names as the Pulse compiler reports them, with readable labels.
const LABELS = {
  fetch: 'Outbound HTTP',
  'secret.get': 'Secret',
  'config.get': 'Config value',
  'kv.get': 'Storage read',
  'kv.put': 'Storage write',
  'kv.delete': 'Storage delete',
  'kv.list': 'Storage list',
};

// ---------- deriving authority from code ----------

class CompileError extends Error {}

/** Turn compiler effects into a sorted list of {capability, resource, line}. */
export function normalize(effects) {
  const seen = new Map();
  for (const e of effects ?? []) {
    const capability = e.capability ?? e.kind;
    if (!capability) continue;
    let resource;
    if (e.resource?.kind === 'literal') {
      resource = capability === 'fetch' ? e.resource.origin ?? e.resource.value : e.resource.value;
    } else {
      resource = '*'; // computed at run time: unbounded
    }
    const key = `${capability} ${resource}`;
    if (!seen.has(key)) {
      seen.set(key, { capability, resource, literal: e.resource?.value ?? null });
    }
  }
  return [...seen.values()].sort((a, b) =>
    `${a.capability} ${a.resource}`.localeCompare(`${b.capability} ${b.resource}`),
  );
}

function deriveFromSource(toolDir) {
  let out;
  try {
    out = execFileSync(PULSE, ['inspect', '--json'], {
      cwd: toolDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    let message = 'pulse inspect failed';
    try {
      const e = JSON.parse(err.stdout || err.stderr).error;
      const first = e.diagnostics?.[0];
      message = first ? `${first.file}:${first.position?.line ?? '?'}: ${first.message}` : e.message;
    } catch {}
    throw new CompileError(message);
  }
  const json = JSON.parse(out);
  if (json.status !== 'ok') throw new Error(`pulse inspect failed for ${toolDir}`);
  // The compiler's positions refer to its normalized source, so locate each
  // literal in the real file for source links.
  const lines = readFileSync(join(toolDir, 'src', 'index.ts'), 'utf8').split('\n');
  return normalize(json.compiler?.effects).map((r) => {
    const i = r.literal ? lines.findIndex((l) => l.includes(r.literal)) : -1;
    return { ...r, line: i >= 0 ? i + 1 : null };
  });
}

function deriveFromBuild(toolDir) {
  const planFile = join(toolDir, 'dist', 'canonical-native-plan.json');
  if (!existsSync(planFile)) throw new Error(`no built plan at ${planFile}`);
  return normalize(JSON.parse(readFileSync(planFile, 'utf8')).effects);
}

// ---------- grants ----------

/** grants/<tool>.json → Set of "capability resource" keys. */
function grantKeys(grants) {
  const keys = new Set();
  for (const [capability, resources] of Object.entries(grants?.allow ?? {})) {
    for (const r of resources) keys.add(`${capability} ${r}`);
  }
  return keys;
}

function readGrantsFile(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

function readGrantsAtRef(ref, relPath) {
  try {
    const text = execFileSync('git', ['show', `${ref}:${relPath}`], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function tools() {
  const dir = join(ROOT, 'tools');
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, '.pulse', 'config.ts')))
    .sort();
}

// ---------- check (pull request) ----------

function check({ base, report, repoUrl, sha }) {
  const results = [];
  for (const tool of tools()) {
    const toolDir = join(ROOT, 'tools', tool);
    const grantsRel = `grants/${tool}.json`;
    let requested;
    try {
      requested = deriveFromSource(toolDir);
    } catch (err) {
      if (!(err instanceof CompileError)) throw err;
      results.push({ tool, error: err.message, rows: [], grantsChanged: false, unused: [] });
      continue;
    }
    const headGrants = grantKeys(readGrantsFile(join(ROOT, grantsRel)));
    const baseGrants = base ? grantKeys(readGrantsAtRef(base, grantsRel)) : headGrants;
    const grantsChanged =
      [...headGrants].some((k) => !baseGrants.has(k)) || [...baseGrants].some((k) => !headGrants.has(k));

    const rows = requested.map((r) => {
      const key = `${r.capability} ${r.resource}`;
      let status;
      if (baseGrants.has(key)) status = 'granted';
      else if (headGrants.has(key)) status = 'pending';
      else status = 'missing';
      return { ...r, status };
    });
    const unused = [...headGrants]
      .filter((k) => !requested.some((r) => `${r.capability} ${r.resource}` === k))
      .map((k) => {
        const i = k.indexOf(' ');
        return { capability: k.slice(0, i), resource: k.slice(i + 1) };
      });
    results.push({ tool, rows, grantsChanged, unused });
  }

  const missing = results.flatMap((t) => t.rows.filter((r) => r.status === 'missing'));
  const pending = results.flatMap((t) => t.rows.filter((r) => r.status === 'pending'));
  const anyGrantChange = results.some((t) => t.grantsChanged);

  const failed = results.filter((t) => t.error);
  const md = renderReport(results, { missing, pending, anyGrantChange, failed, repoUrl, sha });
  if (report) writeFileSync(report, md);
  process.stdout.write(md + '\n');

  if (failed.length) {
    console.error(`\n✗ ${failed.length} tool(s) did not compile, so their authority cannot be derived.`);
    process.exit(1);
  }
  if (missing.length) {
    console.error(`\n✗ ${missing.length} capability request(s) are not granted.`);
    process.exit(1);
  }
  console.error(
    anyGrantChange
      ? '\n✓ Requests match the grants in this pull request. Grant changes need code-owner approval.'
      : '\n✓ All requested authority is already granted.',
  );
}

function renderReport(results, { missing, pending, anyGrantChange, failed, repoUrl, sha }) {
  const lines = ['<!-- pulse-authority -->', '## Pulse authority review', ''];
  if (failed.length) {
    lines.push('### ❌ Authority could not be derived', '', 'These tools did not compile, so nothing about them can be granted:', '');
    for (const t of failed) lines.push(`- \`${t.tool}\`: ${t.error}`);
    lines.push('');
  } else if (missing.length) {
    lines.push(
      `### ❌ Not granted: this change asks for ${missing.length} capabilit${missing.length === 1 ? 'y' : 'ies'} nobody has approved`,
      '',
      'The authority below was **derived from the code by the Pulse compiler**. To proceed, propose it in `grants/` and get approval from the grants code owners.',
      '',
    );
  } else if (pending.length || anyGrantChange) {
    lines.push(
      '### 🔒 Grant change: code-owner approval required',
      '',
      'This pull request changes `grants/`. The check passes only because the requested authority is listed there; **the merge stays blocked until a code owner of `grants/` approves.** Whoever wrote the change cannot approve their own grant.',
      '',
    );
  } else {
    lines.push('### ✅ No new authority', '', 'Everything this change can reach was already granted on the base branch.', '');
  }

  const icon = { granted: '✅ granted', pending: '🔒 **new: granted in this PR, needs approval**', missing: '❌ **not granted**' };
  for (const t of results.filter((r) => !r.error)) {
    lines.push(`#### \`${t.tool}\``, '', '| Capability | Resource | Source | Status |', '| --- | --- | --- | --- |');
    for (const r of t.rows) {
      const label = LABELS[r.capability] ?? r.capability;
      const resource = r.resource === '*' ? '`*` (computed at run time: unbounded)' : `\`${r.resource}\``;
      const src = r.line
        ? repoUrl && sha
          ? `[src/index.ts:${r.line}](${repoUrl}/blob/${sha}/tools/${t.tool}/src/index.ts#L${r.line})`
          : `src/index.ts:${r.line}`
        : '';
      lines.push(`| ${label} | ${resource} | ${src} | ${icon[r.status]} |`);
    }
    for (const u of t.unused) {
      lines.push(`| ${LABELS[u.capability] ?? u.capability} | \`${u.resource}\` | | granted but unused |`);
    }
    lines.push('');
  }
  lines.push(
    '<sub>Derived with `pulse inspect` from the code at this commit. Grants live in `grants/` and are protected by CODEOWNERS and a branch ruleset.</sub>',
  );
  return lines.join('\n');
}

// ---------- verify-build (startup gate) ----------

function verifyBuild(toolDir, grantsFile) {
  const held = deriveFromBuild(resolve(toolDir));
  const grants = grantKeys(readGrantsFile(resolve(grantsFile)));
  const excess = held.filter((r) => !grants.has(`${r.capability} ${r.resource}`));
  for (const r of held) {
    const ok = grants.has(`${r.capability} ${r.resource}`);
    console.log(`  ${ok ? '✓' : '✗'} ${(LABELS[r.capability] ?? r.capability).padEnd(14)} ${r.resource}${ok ? '' : '   ← not granted'}`);
  }
  if (excess.length) {
    console.error(`\nREFUSED: the build holds ${excess.length} capabilit${excess.length === 1 ? 'y' : 'ies'} beyond its grants.`);
    process.exit(1);
  }
  console.log('\nBuild is within its grants.');
}

// ---------- CLI ----------

const [cmd, ...args] = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

if (cmd === 'check') {
  check({
    base: opt('--base'),
    report: opt('--report'),
    repoUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`
      : undefined,
    sha: opt('--sha') ?? process.env.GITHUB_SHA,
  });
} else if (cmd === 'verify-build') {
  verifyBuild(args[0], args[1]);
} else if (cmd === 'manifest') {
  console.log(JSON.stringify(deriveFromSource(resolve(args[0] ?? '.')), null, 2));
} else {
  console.error('usage: authority.mjs check [--base <ref>] [--report <file>] | verify-build <tool-dir> <grants-file> | manifest <tool-dir>');
  process.exit(2);
}
