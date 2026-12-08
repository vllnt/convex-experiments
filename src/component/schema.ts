import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import { variant } from "./validators.js";

/**
 * Sandboxed tables — the experimentation ledger's own concern. No host tables are
 * touched. An experiment is unique within a `scope`; `subjectRef`, variant keys,
 * and the scope are all opaque host-owned strings.
 *
 * - `experiments`    — the experiment definition (variants, weights, lifecycle, salt).
 * - `assignments`    — a subject's sticky variant choice, persisted on first `assign`.
 * - `exposures`      — a deduped per-subject exposure tally (the measurable surface).
 * - `variantTallies` — one row per `(scope, experiment, variant)` holding running
 *   `assigned` / `subjects` (distinct exposed) / `exposures` counts, maintained on
 *   write so `results` reads O(variants) rows instead of scanning every exposure.
 */
export default defineSchema({
  assignments: defineTable({
    assignedAt: v.number(),
    experimentKey: v.string(),
    scope: v.string(),
    subjectRef: v.string(),
    variant: v.string(),
  }).index("by_scope_experiment_subject", [
    "scope",
    "experimentKey",
    "subjectRef",
  ]),

  experiments: defineTable({
    createdAt: v.number(),
    /** Set by a multi-pass `deleteExperiment` until its last pass deletes the row. */
    deleting: v.optional(v.boolean()),
    key: v.string(),
    salt: v.string(),
    scope: v.string(),
    status: v.union(
      v.literal("draft"),
      v.literal("running"),
      v.literal("stopped"),
    ),
    variants: v.array(variant),
  })
    .index("by_scope_key", ["scope", "key"])
    .index("by_scope", ["scope"]),

  exposures: defineTable({
    count: v.number(),
    experimentKey: v.string(),
    firstExposedAt: v.number(),
    lastExposedAt: v.number(),
    scope: v.string(),
    subjectRef: v.string(),
    variant: v.string(),
  })
    .index("by_scope_experiment_subject", [
      "scope",
      "experimentKey",
      "subjectRef",
    ])
    .index("by_scope_experiment", ["scope", "experimentKey"]),

  variantTallies: defineTable({
    assigned: v.number(),
    experimentKey: v.string(),
    exposures: v.number(),
    scope: v.string(),
    subjects: v.number(),
    variant: v.string(),
  })
    .index("by_scope_experiment_variant", ["scope", "experimentKey", "variant"])
    .index("by_scope_experiment", ["scope", "experimentKey"]),
});
