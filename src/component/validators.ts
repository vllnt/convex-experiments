import { v } from "convex/values";

/** A weighted variant — an opaque variant key and its relative selection weight. */
export const variant = v.object({ key: v.string(), weight: v.number() });

/** Experiment lifecycle status. `running` is the only status that enrolls subjects. */
export const experimentStatus = v.union(
  v.literal("draft"),
  v.literal("running"),
  v.literal("stopped"),
);

/**
 * Result of `assign`. `{ variant: null }` — the experiment is absent or not
 * `running`, so nothing is written (the host treats this as control).
 * `{ variant, isNew }` — the enrolled variant key, with `isNew` true only on the
 * call that first persisted the assignment.
 */
export const assignResult = v.union(
  v.object({ variant: v.null() }),
  v.object({ isNew: v.boolean(), variant: v.string() }),
);

/**
 * Result of `logExposure` / `peek`: the subject's variant, or `null` when the
 * experiment is absent or not `running`.
 */
export const exposureResult = v.union(
  v.object({ variant: v.null() }),
  v.object({ variant: v.string() }),
);

/** Projection of an experiment definition returned by `getExperiment` / `listExperiments`. */
export const experimentDefinition = v.object({
  createdAt: v.number(),
  key: v.string(),
  salt: v.string(),
  scope: v.string(),
  status: experimentStatus,
  variants: v.array(variant),
});

/** Projection of a subject's sticky assignment returned by `getAssignment`. */
export const assignmentProjection = v.object({
  assignedAt: v.number(),
  variant: v.string(),
});

/**
 * Per-variant tally returned by `results`. `assigned` and `subjects` together with
 * the configured `weight` let an analyst compute sample-ratio-mismatch (observed
 * vs expected split) and the funnel denominator host-side.
 */
export const variantResult = v.object({
  /** Subjects assigned to this variant (the realized split for SRM). */
  assigned: v.number(),
  /** Total exposure events recorded for this variant. */
  exposures: v.number(),
  /** Distinct subjects exposed to this variant (the funnel denominator). */
  subjects: v.number(),
  /** The variant key. */
  variant: v.string(),
  /** The configured weight from the current definition. */
  weight: v.number(),
});
