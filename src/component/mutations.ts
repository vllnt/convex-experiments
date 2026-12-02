import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation, mutation } from "./_generated/server.js";
import { MAX_ID_LENGTH, MAX_VARIANTS, pickVariant, type Variant } from "../shared.js";
import { assignResult, experimentStatus, exposureResult, variant } from "./validators.js";

/** Reject empty identifiers: an empty scope/key/subjectRef would store a meaningless row. */
function assertNonEmpty(fields: Record<string, string>): void {
  for (const [name, value] of Object.entries(fields)) {
    if (value === "") {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `${name} must be non-empty`,
      });
    }
  }
}

/**
 * Reject an identifier longer than `MAX_ID_LENGTH` UTF-16 code units (JavaScript
 * `string.length`). Called only where new data is written, never on a path that
 * reads, updates the status of, erases or deletes rows that already exist.
 */
function assertMaxLength(fields: Record<string, string>): void {
  for (const [name, value] of Object.entries(fields)) {
    if (value.length > MAX_ID_LENGTH) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `${name} must be at most ${MAX_ID_LENGTH} UTF-16 code units`,
      });
    }
  }
}

/** Reject a variant set over `MAX_VARIANTS`, or with a variant key over `MAX_ID_LENGTH`, and a salt over it. */
function assertDefinitionSize(variants: readonly Variant[], salt: string): void {
  assertMaxLength({ salt });
  if (variants.length > MAX_VARIANTS) {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      reason: "too_many",
      message: `an experiment has at most ${MAX_VARIANTS} variants`,
    });
  }
  for (const candidate of variants) {
    if (candidate.key.length > MAX_ID_LENGTH) {
      throw new ConvexError({
        code: "INVALID_VARIANTS",
        reason: "key_too_long",
        message: `variant keys must be at most ${MAX_ID_LENGTH} UTF-16 code units`,
      });
    }
  }
}

/**
 * Reject a malformed variant set before any write: at least one variant, every
 * weight a positive finite number, and no duplicate variant keys. The thrown
 * `ConvexError` carries a `reason` so the host can branch on the specific failure.
 *
 * @throws `ConvexError({ code: "INVALID_VARIANTS", reason })`
 */
function validateVariants(variants: readonly Variant[]): void {
  if (variants.length === 0) {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      reason: "empty",
      message: "an experiment needs at least one variant",
    });
  }
  const seen = new Set<string>();
  for (const candidate of variants) {
    if (candidate.key === "") {
      throw new ConvexError({
        code: "INVALID_VARIANTS",
        reason: "empty_key",
        message: "variant keys must be non-empty",
      });
    }
    if (!(candidate.weight > 0 && isFinite(candidate.weight))) {
      throw new ConvexError({
        code: "INVALID_VARIANTS",
        reason: "non_positive_weight",
        key: candidate.key,
        message: `variant "${candidate.key}" weight must be a positive finite number`,
      });
    }
    if (seen.has(candidate.key)) {
      throw new ConvexError({
        code: "INVALID_VARIANTS",
        reason: "duplicate_key",
        key: candidate.key,
        message: `duplicate variant key "${candidate.key}"`,
      });
    }
    seen.add(candidate.key);
  }
  // Each weight is finite, but their sum can still overflow and break pickVariant.
  if (!isFinite(variants.reduce((total, candidate) => total + candidate.weight, 0))) {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      reason: "total_too_large",
      message: "the sum of the variant weights must be a finite number",
    });
  }
}

/**
 * The hash salt for an experiment folds in `scope` so the same `subjectRef` lands
 * in an independent bucket per scope (a tenant-correlation bug otherwise) and the
 * host's `salt` re-keys within the scope.
 */
function hashSalt(experiment: Doc<"experiments">): string {
  return `${experiment.scope}:${experiment.salt}`;
}

/** Incrementally maintain the per-`(scope, experiment, variant)` tally row. */
async function bumpTally(
  ctx: MutationCtx,
  scope: string,
  experimentKey: string,
  variantKey: string,
  delta: { assigned?: number; subjects?: number; exposures?: number },
): Promise<void> {
  const assigned = delta.assigned ?? 0;
  const subjects = delta.subjects ?? 0;
  const exposures = delta.exposures ?? 0;
  const row = await ctx.db
    .query("variantTallies")
    .withIndex("by_scope_experiment_variant", (q) =>
      q.eq("scope", scope).eq("experimentKey", experimentKey).eq("variant", variantKey),
    )
    .unique();
  if (row === null) {
    await ctx.db.insert("variantTallies", {
      scope,
      experimentKey,
      variant: variantKey,
      assigned,
      subjects,
      exposures,
    });
  } else {
    await ctx.db.patch("variantTallies", row._id, {
      assigned: row.assigned + assigned,
      subjects: row.subjects + subjects,
      exposures: row.exposures + exposures,
    });
  }
}

/**
 * Return the subject's sticky assignment, persisting a fresh deterministic pick on
 * first sight (and bumping the variant's `assigned` tally). Plain helper (not a
 * Convex function) so `assign` and `logExposure` share one enrollment path. Time is
 * server-sourced by the caller.
 */
async function ensureAssignment(
  ctx: MutationCtx,
  experiment: Doc<"experiments">,
  subjectRef: string,
  now: number,
): Promise<{ variant: string; isNew: boolean }> {
  const existing = await ctx.db
    .query("assignments")
    .withIndex("by_scope_experiment_subject", (q) =>
      q
        .eq("scope", experiment.scope)
        .eq("experimentKey", experiment.key)
        .eq("subjectRef", subjectRef),
    )
    .unique();
  if (existing !== null) {
    return { variant: existing.variant, isNew: false };
  }
  assertMaxLength({ subjectRef });
  const variantKey = pickVariant(experiment.variants, hashSalt(experiment), subjectRef);
  await ctx.db.insert("assignments", {
    scope: experiment.scope,
    experimentKey: experiment.key,
    subjectRef,
    variant: variantKey,
    assignedAt: now,
  });
  return { variant: variantKey, isNew: true };
}

/** True when two variant sets differ in key, weight, or order. */
function variantsChanged(a: readonly Variant[], b: readonly Variant[]): boolean {
  return JSON.stringify(a) !== JSON.stringify(b);
}

/**
 * Create or update an experiment definition, keyed by `(scope, key)`. Returns
 * `{ created: true }` on insert, `{ created: false }` on update. Time is
 * server-sourced.
 *
 * **Immutability once assigned:** `variants` and `salt` are fixed once any subject
 * is assigned — changing them would split the population across two randomizations
 * (some subjects bucketed under the old definition, some the new) and orphan
 * tallies. Status transitions (start/stop) are always allowed. To re-randomize or
 * reweight after enrollment, define a new experiment key.
 *
 * **Size limits (new data only):** a new experiment needs `scope`, `key` and `salt`
 * of at most 512 UTF-16 code units; a new or changed variant set needs at most 100
 * variants whose keys are each at most 512. An update that changes neither
 * `variants` nor `salt` is never rejected for the length of existing values.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `scope` or `key` is empty,
 *   or when `scope`, `key` or `salt` is over 512 UTF-16 code units (new data only).
 * @throws `ConvexError({ code: "INVALID_VARIANTS", reason })` for a bad variant set;
 *   `reason` is `too_many` (over 100) or `key_too_long` (a key over 512) for the caps,
 *   and `total_too_large` when the weights add up to more than a finite number.
 * @throws `ConvexError({ code: "EXPERIMENT_LOCKED" })` when `variants`/`salt` change
 *   after a subject has been assigned.
 * @throws `ConvexError({ code: "EXPERIMENT_DELETING" })` while a multi-pass
 *   `deleteExperiment` for the key is still running.
 */
export const define = mutation({
  args: {
    scope: v.string(),
    key: v.string(),
    variants: v.array(variant),
    salt: v.string(),
    status: experimentStatus,
  },
  returns: v.object({ created: v.boolean() }),
  handler: async (ctx, args) => {
    assertNonEmpty({ scope: args.scope, key: args.key });
    validateVariants(args.variants);
    const existing = await ctx.db
      .query("experiments")
      .withIndex("by_scope_key", (q) =>
        q.eq("scope", args.scope).eq("key", args.key),
      )
      .unique();
    if (existing === null) {
      assertMaxLength({ scope: args.scope, key: args.key });
      assertDefinitionSize(args.variants, args.salt);
      await ctx.db.insert("experiments", {
        key: args.key,
        scope: args.scope,
        status: args.status,
        variants: args.variants,
        salt: args.salt,
        createdAt: Date.now(),
      });
      return { created: true };
    }
    if (existing.deleting === true) {
      throw new ConvexError({
        code: "EXPERIMENT_DELETING",
        message:
          "a deleteExperiment for this key is still running; define it again once getExperiment returns null",
      });
    }
    const definitionChanged =
      variantsChanged(existing.variants, args.variants) || existing.salt !== args.salt;
    if (definitionChanged) {
      assertDefinitionSize(args.variants, args.salt);
      const firstAssignment = await ctx.db
        .query("assignments")
        .withIndex("by_scope_experiment_subject", (q) =>
          q.eq("scope", args.scope).eq("experimentKey", args.key),
        )
        .first();
      if (firstAssignment !== null) {
        throw new ConvexError({
          code: "EXPERIMENT_LOCKED",
          message:
            "variants and salt are immutable once subjects are assigned; define a new experiment key to re-randomize",
        });
      }
    }
    if (definitionChanged) {
      await ctx.db.patch("experiments", existing._id, {
        status: args.status,
        variants: args.variants,
        salt: args.salt,
      });
    } else if (existing.status !== args.status) {
      await ctx.db.patch("experiments", existing._id, { status: args.status });
    }
    return { created: false };
  },
});

/**
 * Move an experiment to a new lifecycle `status`. Returns `false` when no
 * experiment exists for `(scope, key)`, `true` when it exists. Stopping an
 * experiment freezes enrollment (`assign` returns `{ variant: null }`) while
 * leaving recorded assignments and exposures intact. Applies no length limit, so
 * an experiment stored with a longer `scope` or `key` can still change status.
 */
export const setStatus = mutation({
  args: { scope: v.string(), key: v.string(), status: experimentStatus },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    assertNonEmpty({ scope: args.scope, key: args.key });
    const existing = await ctx.db
      .query("experiments")
      .withIndex("by_scope_key", (q) =>
        q.eq("scope", args.scope).eq("key", args.key),
      )
      .unique();
    if (existing === null) {
      return false;
    }
    if (existing.status !== args.status) {
      await ctx.db.patch("experiments", existing._id, { status: args.status });
    }
    return true;
  },
});

/**
 * Enroll `subjectRef` and return the sticky variant. `{ variant: null }` when the
 * experiment is absent or not `running` (the host treats it as control). When
 * `running`, the first call deterministically picks and persists a variant
 * (`isNew: true`); later calls replay it (`isNew: false`). Time is server-sourced.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when an argument is empty, or
 *   when a new assignment's `subjectRef` is over 512 UTF-16 code units. A stored
 *   assignment with a longer `subjectRef` is still replayed.
 */
export const assign = mutation({
  args: { scope: v.string(), key: v.string(), subjectRef: v.string() },
  returns: assignResult,
  handler: async (ctx, args) => {
    assertNonEmpty({ scope: args.scope, key: args.key, subjectRef: args.subjectRef });
    const experiment = await ctx.db
      .query("experiments")
      .withIndex("by_scope_key", (q) =>
        q.eq("scope", args.scope).eq("key", args.key),
      )
      .unique();
    if (experiment === null || experiment.status !== "running") {
      return { variant: null };
    }
    const result = await ensureAssignment(ctx, experiment, args.subjectRef, Date.now());
    if (result.isNew) {
      await bumpTally(ctx, args.scope, args.key, result.variant, { assigned: 1 });
    }
    return result;
  },
});

/**
 * Record that `subjectRef` was exposed and return their variant, enrolling if
 * needed. A subject's first exposure inserts their exposure row and adds 1 to the
 * variant tally's `subjects` + `exposures` (and `assigned` when this call enrolled
 * them). The per-variant tally row is patched, or inserted if no earlier `assign`
 * or `logExposure` created it. Later exposures bump the row's `count` and the
 * tally's `exposures` only (deduped per subject). `{ variant: null }`
 * when the experiment is absent or not `running`. Time is server-sourced.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when an argument is empty, or
 *   when enrolling a new subject whose `subjectRef` is over 512 UTF-16 code units.
 *   A subject already stored with a longer `subjectRef` can still log exposures.
 */
export const logExposure = mutation({
  args: { scope: v.string(), key: v.string(), subjectRef: v.string() },
  returns: exposureResult,
  handler: async (ctx, args) => {
    assertNonEmpty({ scope: args.scope, key: args.key, subjectRef: args.subjectRef });
    const experiment = await ctx.db
      .query("experiments")
      .withIndex("by_scope_key", (q) =>
        q.eq("scope", args.scope).eq("key", args.key),
      )
      .unique();
    if (experiment === null || experiment.status !== "running") {
      return { variant: null };
    }
    const now = Date.now();
    const { variant: variantKey, isNew } = await ensureAssignment(
      ctx,
      experiment,
      args.subjectRef,
      now,
    );
    const existing = await ctx.db
      .query("exposures")
      .withIndex("by_scope_experiment_subject", (q) =>
        q
          .eq("scope", args.scope)
          .eq("experimentKey", args.key)
          .eq("subjectRef", args.subjectRef),
      )
      .unique();
    if (existing === null) {
      await ctx.db.insert("exposures", {
        scope: args.scope,
        experimentKey: args.key,
        subjectRef: args.subjectRef,
        variant: variantKey,
        firstExposedAt: now,
        lastExposedAt: now,
        count: 1,
      });
      await bumpTally(ctx, args.scope, args.key, variantKey, {
        assigned: isNew ? 1 : 0,
        subjects: 1,
        exposures: 1,
      });
    } else {
      await ctx.db.patch("exposures", existing._id, {
        lastExposedAt: now,
        count: existing.count + 1,
      });
      await bumpTally(ctx, args.scope, args.key, variantKey, {
        assigned: isNew ? 1 : 0,
        exposures: 1,
      });
    }
    return { variant: variantKey };
  },
});

/**
 * Erase a subject's footprint in one experiment — their assignment and exposure
 * rows — decrementing the variant tallies accordingly. The GDPR right-to-erasure
 * primitive for a `subjectRef` that maps to a person. Returns `true` if anything
 * was deleted. Loop over `listExperiments` to erase a subject across a scope.
 * Applies no length limit, so rows stored with a longer `subjectRef` can be erased.
 */
export const forgetSubject = mutation({
  args: { scope: v.string(), key: v.string(), subjectRef: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    assertNonEmpty({ scope: args.scope, key: args.key, subjectRef: args.subjectRef });
    let deleted = false;
    const assignment = await ctx.db
      .query("assignments")
      .withIndex("by_scope_experiment_subject", (q) =>
        q
          .eq("scope", args.scope)
          .eq("experimentKey", args.key)
          .eq("subjectRef", args.subjectRef),
      )
      .unique();
    if (assignment !== null) {
      await bumpTally(ctx, args.scope, args.key, assignment.variant, {
        assigned: -1,
      });
      await ctx.db.delete("assignments", assignment._id);
      deleted = true;
    }
    const exposure = await ctx.db
      .query("exposures")
      .withIndex("by_scope_experiment_subject", (q) =>
        q
          .eq("scope", args.scope)
          .eq("experimentKey", args.key)
          .eq("subjectRef", args.subjectRef),
      )
      .unique();
    if (exposure !== null) {
      await bumpTally(ctx, args.scope, args.key, exposure.variant, {
        subjects: -1,
        exposures: -exposure.count,
      });
      await ctx.db.delete("exposures", exposure._id);
      deleted = true;
    }
    return deleted;
  },
});

/**
 * Delete an experiment and all of its data — the definition, every assignment,
 * exposure, and tally row. Bounded: removes up to `batch` rows per table per pass
 * and self-reschedules until the children are drained, then deletes the definition.
 * Until then the definition is marked `deleting`, so `define` refuses it.
 * Idempotent and safe to call on an absent experiment. Returns the rows removed
 * this pass. Applies no length limit, so an experiment stored with a longer `scope`
 * or `key` can be deleted.
 */
export const deleteExperiment = mutation({
  args: { scope: v.string(), key: v.string(), batch: v.number() },
  returns: v.number(),
  handler: async (ctx, args) => {
    assertNonEmpty({ scope: args.scope, key: args.key });
    if (!Number.isFinite(args.batch) || !Number.isInteger(args.batch) || args.batch < 1 || args.batch > 500) {
      throw new ConvexError({
        code: "INVALID_BATCH",
        message: "batch must be an integer between 1 and 500",
      });
    }
    return await deletePass(ctx, args);
  },
});

/**
 * A rescheduled `deleteExperiment` pass, pinned to the definition the delete
 * started on (`experimentId`, or `null` when there was none). It does nothing when
 * the `(scope, key)` row is no longer that definition: another chain finished the
 * delete, and a newer definition (with its own data) must not be touched.
 */
export const deleteExperimentPass = internalMutation({
  args: {
    scope: v.string(),
    key: v.string(),
    batch: v.number(),
    experimentId: v.union(v.id("experiments"), v.null()),
  },
  returns: v.number(),
  handler: async (ctx, args) => deletePass(ctx, args, args.experimentId),
});

/**
 * One delete pass. `pinned` is the definition id a rescheduled pass belongs to
 * (`undefined` for the host's call, which deletes whatever the key holds now).
 */
async function deletePass(
  ctx: MutationCtx,
  args: { scope: string; key: string; batch: number },
  pinned?: Id<"experiments"> | null,
): Promise<number> {
  const def = await ctx.db
    .query("experiments")
    .withIndex("by_scope_key", (q) =>
      q.eq("scope", args.scope).eq("key", args.key),
    )
    .unique();
  const current = def === null ? null : def._id;
  if (pinned !== undefined && pinned !== current) {
    return 0;
  }
  let removed = 0;
  const assignments = await ctx.db
    .query("assignments")
    .withIndex("by_scope_experiment_subject", (q) =>
      q.eq("scope", args.scope).eq("experimentKey", args.key),
    )
    .take(args.batch);
  for (const row of assignments) {
    await ctx.db.delete("assignments", row._id);
    removed++;
  }
  const exposures = await ctx.db
    .query("exposures")
    .withIndex("by_scope_experiment", (q) =>
      q.eq("scope", args.scope).eq("experimentKey", args.key),
    )
    .take(args.batch);
  for (const row of exposures) {
    await ctx.db.delete("exposures", row._id);
    removed++;
  }
  const tallies = await ctx.db
    .query("variantTallies")
    .withIndex("by_scope_experiment", (q) =>
      q.eq("scope", args.scope).eq("experimentKey", args.key),
    )
    .take(args.batch);
  for (const row of tallies) {
    await ctx.db.delete("variantTallies", row._id);
    removed++;
  }
  const drained =
    assignments.length < args.batch &&
    exposures.length < args.batch &&
    tallies.length < args.batch;
  if (!drained) {
    // Mark the definition so `define` refuses it until the last pass deletes it;
    // otherwise a re-definition would be wiped by the passes still pending.
    if (def !== null && def.deleting !== true) {
      await ctx.db.patch("experiments", def._id, { deleting: true });
    }
    // Pin the next pass to this definition, so a pass left over from a second
    // chain never deletes a definition created after this one is gone.
    await ctx.scheduler.runAfter(0, internal.mutations.deleteExperimentPass, {
      scope: args.scope,
      key: args.key,
      batch: args.batch,
      experimentId: current,
    });
    return removed;
  }
  if (def !== null) {
    await ctx.db.delete("experiments", def._id);
  }
  return removed;
}
