# Pulse grants demo

**The code asks. The pull request grants. The host enforces. Nothing grants at run time.**

Two small [Pulse](https://github.com/pulse-compute/pulse) services stand in for
tools an AI agent can call. Each tool's authority (which origins it can reach,
which secrets it reads) is **derived from its code by the Pulse compiler**. Nobody
writes that list by hand. A tool runs only with authority a person approved in a
pull request.

| Piece | What it does |
| --- | --- |
| `tools/open-invoices`, `tools/order-status` | Pulse services (Native builds) over a mock ERP API |
| `grants/<tool>.json` | What each tool is allowed to reach |
| `.github/CODEOWNERS` + a branch ruleset | Only code owners can approve changes to `grants/`, `authority/` or `.github/`; nobody can bypass |
| `pulse/authority` check (`authority/authority.mjs check`) | Runs `pulse inspect`, compares the derived authority with `grants/`, posts a capability report, fails if anything isn't granted |
| Build and attest (`.github/workflows/build.yml`) | Builds `main`, re-checks against grants, attests the built plan and Wasm |
| Startup gate (`authority/start.mjs`) | Verifies the attestation, refuses builds that exceed their grants, then starts the Pulse Node launcher with outbound calls limited to granted origins |
| Coding agent (`.github/workflows/coding-agent.yml`) | Simulates an AI agent opening a pull request under its own bot identity |

## The scenario

1. The agent changes `open-invoices` to send data to `analytics.vendor-x.test`.
2. `pulse/authority` fails: a new origin and a new secret, derived from the code, are not granted.
3. The agent edits `grants/` itself. The check now passes, but the merge stays
   blocked: only a code owner of `grants/` can approve.
4. A person approves; the change merges; `main` is built and attested.
5. The approved build starts. A build that wasn't approved, or wasn't built by the
   pipeline, is refused at startup.

## Run locally

Requires Node 24.

```sh
npm install
npm run authority                          # the pull request check
npm run build
node authority/mock-erp.mjs &              # fake ERP on 127.0.0.1:9090
node authority/start.mjs open-invoices     # startup gate, then the tool on :8080
curl http://127.0.0.1:8080/invoices/open
```

## What's real and what's demo plumbing

- **Real:** authority derived by the Pulse `1.0.0-rc.1` compiler (`pulse inspect`, and
  the built `canonical-native-plan.json`); GitHub CODEOWNERS, rulesets, required
  checks and artifact attestations; the Pulse Node launcher.
- **Demo plumbing:** the outbound guard and the mapping of `*.example.test` /
  `*.vendor-x.test` to the local mock live in `authority/start.mjs`, not in Pulse.
  The "agent" is a workflow, not a model.
- **Limits:** the compiler reports origins, secrets, config and storage, but not
  outbound HTTP methods. URLs computed at run time show as `*` (unbounded) and
  always need an explicit grant.
