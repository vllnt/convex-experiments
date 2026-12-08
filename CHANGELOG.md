# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Internal: code meets @vllnt/eslint-config 2.4.0 and @vllnt/typescript with no loosening; no API change.

## [0.2.1] - 2026-12-02

### Changed

- Internal: privacy check gives the same result on macOS as on Linux (unsupported pattern forms are refused instead of silently missing); scripts run on macOS bash 3.2; CI fails red on an invalid private-pattern secret line. No effect on the published code.

### Fixed

- `define` rejects variant weights whose sum overflows to `Infinity` (`INVALID_VARIANTS`, reason `total_too_large`); before, every subject went to the last variant. Re-running `define` with an already stored overflowing set now throws too; `setStatus` still works on it, and `assign` still sends every subject to its last variant until you define a new experiment key to replace it.
- `define` throws `EXPERIMENT_DELETING` while a multi-pass `deleteExperiment` for the same key is still running; before, it updated the old definition and the pending passes then deleted it and its new data. If the passes stop for good, call `deleteExperiment` again to finish. Rollback: this adds an optional `deleting` field to the experiments table, so deploying 0.2.0 again fails Convex schema validation while any experiment still has it set; finish pending deletes first.
- `deleteExperiment` called twice (for example a retry or a double click) no longer lets a pass left over from the second call delete a definition created after the first call finished, along with that definition's data. Each scheduled pass is now pinned to the definition it started on and does nothing once that definition is gone or replaced.
- ROADMAP marks the shipped `./react` hooks as done, and its release status no longer names a version that goes stale with each release.

## [0.2.0] - 2026-11-28

### Added

- Ship `docs/API.md`, `CHANGELOG.md` and `llms.txt` in the npm package, so coding agents can read
  docs that match the installed version from `node_modules/@vllnt/convex-experiments/`. `llms.txt`
  links the shipped files relatively.
- `docs/API.md` documents the `./react`, `./test` and `./convex.config` entry points and the
  exported types, and every public export has TSDoc.
- Document that `listExperiments` returns rows in creation order, and that `convex-test` 0.0.72 and
  later need `convex ^1.46.0` (use 0.0.71 or older on `convex` 1.45).

### Changed

- **Breaking:** Assignment now mixes the hash: FNV-1a over the UTF-16 code units of
  `"<scope>:<salt>:<subjectRef>"` is followed by a 32-bit finalizer (murmur3 `fmix32`), so weights
  hold for similar or sequential `subjectRef`s. Stored assignments are kept. A subject not yet
  assigned in an experiment that runs across the upgrade, `peek` for such a subject, and a subject
  re-enrolled after `forgetSubject` can land in a different variant than 0.1.0 picked. What to do:
  finish such experiments before upgrading, or stop them and do not restart them after the upgrade
  (a restarted experiment mixes the two hashes), or define a new experiment key.
- **Breaking:** `define`, `setStatus`, `assign`, `logExposure`, `forgetSubject` and
  `deleteExperiment` reject an empty `scope`, `key` or `subjectRef` with
  `ConvexError({ code: "INVALID_ARGUMENT" })`, and `define` rejects an empty variant key with
  `INVALID_VARIANTS` (`reason: "empty_key"`); 0.1.0 accepted them. What to do: pass non-empty
  identifiers (including `defaultScope`), or validate them before calling. Before upgrading, erase
  or delete with 0.1.0 any data stored under an empty identifier; after the upgrade, `forgetSubject`
  and `deleteExperiment` reject it too.
- **Breaking:** New data is capped. `scope`, `key`, `salt`, `subjectRef` and each variant key may be
  at most 512 UTF-16 code units (JavaScript `string.length`: an emoji counts as 2; neither
  characters nor UTF-8 bytes), and an experiment at most 100 variants; 0.1.0 accepted any length
  and count. Over the cap, `define` (new experiment, or a changed `variants` or `salt`), and
  `assign` and `logExposure` (a new subject) throw `ConvexError({ code: "INVALID_ARGUMENT" })`, or
  `INVALID_VARIANTS` with `reason: "key_too_long"` for a variant key and `reason: "too_many"` for
  the count. Data stored by 0.1.0 over a cap stays readable, and `setStatus`, `forgetSubject`,
  `deleteExperiment`, a `define` that changes only `status`, and `assign` or `logExposure` for a
  subject already stored all keep working. A `define` that changes `variants` or `salt` is checked
  as new data, even if it keeps the old over-long value, and an experiment with assignments stays
  locked. What to do: keep identifiers within 512 and use at most 100 variants; for an existing
  experiment with a longer key or more variants, define a new shorter key.
- `define` and `setStatus` skip the write when nothing changed, so an idempotent re-define or a
  repeated `setStatus` no longer invalidates subscriptions that read the definition (`getExperiment`,
  `listExperiments`, `peek`, `results`). Return values are unchanged.
- `deleteExperiment` deletes the definition in the same pass once every child table returns fewer
  rows than `batch`, so a small experiment is gone after one call instead of after a scheduled
  follow-up pass. It still returns the child rows removed by that pass.
- A `logExposure` that enrolls a subject updates its variant tally once instead of twice (same
  counts, one write fewer).
- `engines.node` moved from `>=18` to `>=20`, because the oldest supported `convex` peer (1.45) needs
  Node >=20. The `convex` peer range stays `^1.45.0` and `react >=18` stays an optional peer
  (both unchanged).
- Rework the README for coding agents (fixed section order, type-checked examples, an errors table,
  a limits list, "For coding agents" and "Related packages" sections) and rewrite `docs/API.md` with
  one heading per export. `llms.txt` is the single LLM index; the generated `llms-full.txt` is gone.
- Package metadata: `description` and `keywords` match the code, and `homepage` points at
  `https://oss.vllnt.com/packages/convex-experiments`.
- Internal: CI, publishing, tests and dev tooling hardened and upgraded; the CI and publish
  workflows install pnpm with Corepack instead of an outside action, the privacy guard pins its
  GitHub actions to commit SHAs, the Renovate config is gone (dependency updates are a manual pass
  under the 7-day rule), and `jsdom` and `@testing-library/react` are no longer dev dependencies (the
  React hook tests render with `react-dom/server`); every push to `main` now publishes a canary,
  whichever files it changes; no effect on the published API.

### Removed

- Test files (`src/**/*.test.*`, `src/**/*.spec.*`) are no longer in the published package.

### Fixed

- Weighted splits now hold for similar or sequential `subjectRef`s. The bucket hash had no final
  mixing, so refs such as `u0..u199` landed next to each other: on a real backend a 90:10 split gave
  200/0 and a 1:1 split over `u0..u19` gave 20/0. Random UUIDs were not skewed.
- Correct shipped doc comments: `results` returns a zeroed row per defined variant (not `[]`) for an
  experiment with no enrollment, `weight` is never `0`, `setStatus` returns `true` whenever the
  experiment exists, and `define` sets `status` on every call (omitting it on a re-define resets it
  to the client `defaultStatus`).
- Make the `/test` entry type-check for consumers using `moduleResolution: nodenext`: relative imports
  in `src/` use explicit `.js` extensions and `src/test.ts` references `vite/client` types.
- `register()` from `/test` accepts a host app's `convexTest(hostSchema, modules)` instance. It was
  typed against the component's own schema, so any host schema with other tables failed with TS2345.

## [0.1.0] - 2026-09-01

### Added

- First release of `@vllnt/convex-experiments`.
- Deterministic, sticky variant assignment: `pickVariant` hashes `(salt, subjectRef)` with FNV-1a
  onto the cumulative-weight line, so the same subject always lands in the same weighted bucket —
  sticky before persistence, weight-respecting, and stable across concurrent first-`assign` calls.
- `define` / `setStatus` lifecycle (`draft → running → stopped`); only `running` enrolls, and
  stopping freezes new enrollment while preserving recorded assignments and exposures.
- `assign` returns `{ variant: null }` (not enrolled) or `{ variant, isNew }`, persisting the pick on
  first sight and replaying it afterwards.
- `logExposure` dedups exposures into one tallied row per subject; `results` reports distinct
  subjects and total exposures per variant.
- `salt` defaults to the experiment key and seeds the assignment hash.
- Scopes namespace experiments per tenant / surface; server-sourced timestamps throughout.
- Fully typed end to end — variant keys, weights, statuses, and refs are concrete types; no `v.any()`.
- `define` rejects an empty variant set, a non-positive/non-finite weight, or a duplicate variant key
  with `ConvexError({ code: "INVALID_VARIANTS" })`.
- Optional `@vllnt/convex-experiments/react` entry — `useVariant` (flicker-free, on `peek`),
  `useAssignment`, `useExperimentResults`. Thin `useQuery` wrappers over the host's re-exported refs;
  `react` is an optional peer dep; render-tested in jsdom at 100%.
- `peek` — a read-only, deterministic query that returns a subject's sticky variant **without
  persisting** (the SSR / flicker-free first-paint path).
- `listExperiments(scope, status?)` — discovery / management surface.
- `forgetSubject` — erase one subject's assignment + exposure (GDPR right-to-erasure), decrementing
  tallies; `deleteExperiment` — bounded, self-rescheduling cascade delete of an experiment + all data.
- `results` now returns `assigned` and `weight` per variant (alongside `subjects`/`exposures`) so a
  host can check sample-ratio-mismatch, and reads maintained `variantTallies` in **O(variants)**
  instead of scanning every exposure row.
- `INVALID_VARIANTS` errors now carry a `reason` (`empty` / `non_positive_weight` / `duplicate_key`).

### Changed

- Treat Convex `_generated` output as CLI-owned, exclude it from formatting, and expose a
  dedicated codegen script.
- Refresh all direct dependencies to their latest compatible releases for canary validation.
- Require `convex@^1.45.0` and update `convex-test` to `^0.0.56`.
- **`scope` is folded into the assignment hash** (`${scope}:${salt}`) so the same `subjectRef` buckets
  independently per scope — fixes cross-tenant assignment correlation.

### Fixed

- Reject zero, fractional, non-finite, negative, and oversized experiment-deletion batches to
  prevent infinite self-scheduling and oversized transactions.
- **Definition immutability (`EXPERIMENT_LOCKED`).** Changing `variants` or `salt` after a subject is
  assigned now throws instead of silently splitting the population across two randomizations. The
  earlier "change salt to re-randomize" claim was incorrect for enrolled subjects and is removed from
  the docs; re-randomize by defining a new experiment key.
