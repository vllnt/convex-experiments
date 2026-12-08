<!-- convex-ai-start -->

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read
`example/convex/_generated/ai/guidelines.md` first** for important guidelines on
how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running
`npx convex ai-files install`.

<!-- convex-ai-end -->

`example/convex/_generated/ai/guidelines.md` is generated and not committed, so a fresh clone does
not have it: create it with `npx convex ai-files install` (in this repo:
`pnpm exec convex ai-files install`). That command also creates `CLAUDE.md` and the
`.claude/skills/convex*` folders, which this repo does not allow (`pnpm lint` fails while `CLAUDE.md`
or `.claude/` exists), so delete them, then remove `.claude/skills/` and `.claude/` if they are now
empty, and keep `AGENTS.md` as committed. The other files it writes (`.agents/`, `skills-lock.json`
and the files under `example/convex/_generated/ai/`) are git-ignored and can stay.

# @vllnt/convex-experiments

Deterministic A/B testing for Convex: sticky weighted variant assignment, deduped exposure tracking
and per-variant tallies, as a Convex component. It follows the vllnt Component Standard (see the
`oss-packages` hub `AGENTS.md`).

## Agent instructions

`AGENTS.md` is the sole agent-instruction source for this repository. Do not add
`CLAUDE.md` or `.claude` content.

## Architecture

```
src/
├── shared.ts              # constants + pure deterministic assignment (fnv1a, pickVariant)
├── test.ts                # convex-test register() helper
├── react/
│   └── index.tsx          # optional ./react hooks (useVariant, useAssignment, useExperimentResults)
├── client/
│   ├── index.ts           # Experiments class (consumer-facing API)
│   └── types.ts           # public TypeScript interfaces
└── component/
    ├── schema.ts           # sandboxed tables: experiments, assignments, exposures, variantTallies
    ├── convex.config.ts    # defineComponent("experiments")
    ├── mutations.ts        # define, setStatus, assign, logExposure, forgetSubject, deleteExperiment
    ├── queries.ts          # getExperiment, listExperiments, getAssignment, peek, results
    └── validators.ts       # shared validators (variant, assignResult, variantResult, …)
```

Sandboxed tables, all keyed by `(scope, experimentKey, …)`, no host tables touched:

- `experiments`    — the definition (`variants`, weights, `status`, `salt`, and `deleting` while a
  multi-pass `deleteExperiment` runs), unique per `(scope, key)`.
- `assignments`    — a subject's sticky variant, persisted on first `assign`.
- `exposures`      — a deduped per-subject exposure row (one row per subject; `count` bumps).
- `variantTallies` — one row per `(scope, experiment, variant)` holding running `assigned` /
  `subjects` (distinct exposed) / `exposures` counts, maintained on write so `results` reads
  O(variants) rows instead of scanning the exposure table.

## Ownership boundary

**Component owns:**

- The four tables — definitions, sticky assignments, the deduped exposure ledger, the variant tallies
- Deterministic weighted assignment — `pickVariant` is a pure function of `(scope:salt, subjectRef)`
- Exposure dedup + the maintained tallies (`assigned`/`subjects`/`exposures` per variant)
- Lifecycle: `draft → running → stopped`; definition immutability once assigned; cascade delete + erasure
- Variant validation (`INVALID_VARIANTS`), the `EXPERIMENT_LOCKED` guard, and server-sourced time

**Host owns:**

- The experiment key, the variant keys and their weights (their meaning)
- `subjectRef` — an opaque identity string; the component never assumes its shape or source
- The **outcome metric** — conversions/revenue/retention live in the host's own tables, joined on
  the variant the component assigned (see `example/convex/mutations.ts`)
- **Statistical inference** — `results` returns `assigned`/`subjects`/`exposures`/`weight` per variant
  (enough to compute sample-ratio-mismatch); significance/CIs are the host's to compute
- Auth and authorization — who may define, start, stop, enroll, erase, or delete

**Auth:** the component is completely auth-agnostic. The host resolves identity, decides access, and
passes an opaque `subjectRef`. `scope` namespaces per tenant / surface; both are opaque strings.

## Key design decisions

- **Deterministic, sticky assignment (storage-free, then persisted):** `pickVariant` hashes
  `(scope:salt, subjectRef)` with FNV-1a over UTF-16 code units, then a 32-bit finalizer (murmur3
  `fmix32`), and maps it onto the cumulative-weight line, so the same subject always lands in the same
  weighted bucket — sticky even before anything is written. `assign` persists that pick on first sight
  (and bumps the variant's `assigned` tally); later calls replay it.

- **Finalizer after FNV-1a:** plain FNV-1a leaves refs that differ only in their last characters
  (`u0..u199`, `user-1`, `42`) next to each other on the weight line, so a 90:10 split gave 200/0 on a
  real backend. `fmix32` spreads every input bit across the output; the pinned vectors in
  `src/unit.test.ts` catch any change to the hash input, separator or finalizer, which would move every
  unassigned subject of a running experiment (a breaking change).

- **`scope` is folded into the hash:** the bucket input is `${scope}:${salt}` so the same `subjectRef`
  buckets **independently per scope** — without this, a multi-tenant host running the "same" experiment
  per tenant would correlate every shared subject's assignment.

- **Definition is immutable once assigned (`EXPERIMENT_LOCKED`):** `define`-update may change `status`
  freely, but changing `variants` or `salt` after any subject is assigned throws — it would split the
  population across two randomizations (old subjects bucketed under the old definition, new under the
  new) and orphan tallies. To re-randomize or reweight, define a **new experiment key**. (Earlier docs
  wrongly promised "change salt to re-randomize"; that silently corrupts a live experiment, so it is
  now rejected.)

- **Input caps, for new data only:** `scope`, `key`, `salt`, `subjectRef` and each variant key are at
  most 512 UTF-16 code units (`string.length`, not characters or UTF-8 bytes); an experiment has at
  most 100 variants. Over the cap throws `ConvexError` `INVALID_ARGUMENT`, or `INVALID_VARIANTS` with
  reason `key_too_long` (variant key) or `too_many` (count). Only a mutation writing a new value checks
  (`define` for a new experiment or changed `variants`/`salt`; `assign`/`logExposure` for a new
  subject), after the empty-identifier check; older longer rows stay readable, erasable, deletable.

- **O(variants) `results` via maintained tallies:** `results` reads the `variantTallies` rows — one per
  defined variant — rather than scanning every exposure row, so it doesn't hit Convex read limits or
  trigger a full re-scan on each exposure. It returns `assigned`, distinct `subjects`, total
  `exposures`, and the configured `weight` so a host can run a sample-ratio-mismatch check.

- **`peek` — read-only deterministic assignment:** a query returns a subject's sticky variant
  **without persisting** (stored assignment if present, else the deterministic pick). This is the
  SSR / server-component path and the flicker-free first-paint source for the `useVariant` React
  hook; the `logExposure` mutation then enrolls + tallies.

- **Lifecycle + erasure:** `deleteExperiment` cascade-deletes the definition + assignments + exposures
  + tallies (bounded, self-rescheduling). `forgetSubject` erases one subject's assignment + exposure
  (decrementing tallies) — the GDPR right-to-erasure primitive for a `subjectRef` that maps to a person.

- **Enrollment gated on `running`:** `assign`/`logExposure`/`peek` return `{ variant: null }` when the
  experiment is absent, `draft`, or `stopped`. Stopping freezes new enrollment while preserving data.

- **Deduped exposure tally:** `logExposure` upserts one row per subject (`count` + timestamps); the
  distinct-subject count is what `results` reports as `subjects`.

- **Assignment vs measurement split (compose, never merge):** this component **assigns** + **counts
  exposure**; it does not own release control (a feature-flag component) nor the conversion metric (the
  host measures in its own tables and joins on the variant).

- **Pure string hash, not `crypto.subtle`:** the component runs in a V8 isolate, so assignment uses a
  synchronous FNV-1a hash plus `fmix32` — keeping `pickVariant` callable inside a mutation.

- **Fully typed, zero `v.any()`:** variant keys, weights, statuses, and refs are concrete types.

- **Server-sourced time:** every handler reads `Date.now()` itself; no API accepts a caller timestamp.

- **Optional `./react` front-tooling:** thin hooks (`useVariant` on the deterministic `peek` for a
  flicker-free first paint, `useAssignment`, `useExperimentResults`) wrap `useQuery` over the host's
  **re-exported** query refs — the component never owns the host `api`. `react` is an optional peer
  dep (a backend-only consumer pulls none of it); the hooks are render-tested at 100% with `react-dom/server` (no DOM). No
  secret/cross-subject data is exposed (no-leak rule).

## Conventions

- Mutations in `mutations.ts`, queries in `queries.ts` (enforced by the `convexNode` preset of `@vllnt/eslint-config`).
- Explicit `args` + `returns` on every Convex function.
- Concrete typed args throughout — no `v.any()` dumps (none is needed here).
- 100% test coverage is BLOCKING (`vitest.config.mts` thresholds: statements, branches, functions, lines).
- Runtime deps: only official `@convex-dev/*` + `@vllnt/*`.

## Repository policy

- Match surrounding code and make the smallest coherent change.
- Keep public APIs typed, validate trust boundaries, and never commit secrets.
- Use a feature branch, signed no-reply commits, and the repository's required checks.
- Update affected documentation in the same commit and grep stale values.

## Docs sync

| Changed | Update in the same commit |
|---------|--------------------------|
| Public API (define/setStatus/assign/logExposure/forgetSubject/deleteExperiment/getExperiment/listExperiments/getAssignment/peek/results) | README `## API` table, `docs/API.md` heading per export, `llms.txt` context |
| Config options / defaults (`defaultScope`, `defaultStatus`, `salt`, delete batch) | README `## Limits and gotchas`, `docs/API.md` `Experiments` section |
| Schema / tables / indexes | this file (Architecture: the tree and the table list) |
| Error codes, reasons, messages (`INVALID_ARGUMENT`, `INVALID_VARIANTS`, `INVALID_BATCH`, `EXPERIMENT_LOCKED`, `EXPERIMENT_DELETING`) | README `## Errors and fixes`, `docs/API.md` → `## Error codes` table |
| `peerDependencies.convex` version | `llms.txt` context line (`convex@^X.Y.Z`), `docs/API.md` Compatibility line, README `## Compatibility` |
| Assignment / exposure / tally semantics | `docs/API.md`, Key design decisions above |
| Any change | `pnpm generate:llms`, then `pnpm build && pnpm test:package` (runs `scripts/check-documentation.mjs`, the CI-enforced docs contract) |

Grep old values before committing (e.g. `git grep "1.36.1"` → must be empty).

## Foundation

This package follows @vllnt/typescript and @vllnt/eslint-config strictly. Never turn off a tsconfig flag, add a
local rule override or ignore, or use an inline eslint config to get green. A disable comment is for one line, names
the rule and gives a reason (`// eslint-disable-next-line <rule> -- <why>`). If a rule is wrong, fix it in
@vllnt/eslint-config. `pnpm lint` and `pnpm typecheck` pass with zero warnings.

## Generated code

- Every `**/_generated/**` file is owned exclusively by Convex CLI codegen.
- Never create, edit, lint, or format generated files manually.
- Run `pnpm codegen` to regenerate them and commit the generated output unchanged.
