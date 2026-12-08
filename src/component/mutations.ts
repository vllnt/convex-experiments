import { ConvexError, v } from "convex/values";

import {
  MAX_ID_LENGTH,
  MAX_VARIANTS,
  pickVariant,
  type Variant,
} from "../shared.js";

import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation, mutation } from "./_generated/server.js";
import {
  assignResult,
  experimentStatus,
  exposureResult,
  variant,
} from "./validators.js";

/**
 * An argument name and its value. Checks take an ordered list, so when more than one
 * argument is bad, the error names the first one in that order.
 */
type Field = readonly [name: string, value: string];

/** Reject empty identifiers: an empty scope/key/subjectRef would store a meaningless row. */
function assertNonEmpty(fields: readonly Field[]): void {
  const empty = fields.find(([, value]) => value === "");
  if (empty !== undefined) {
    throw new ConvexError({
      code: "INVALID_ARGUMENT",
      message: `${empty[0]} must be non-empty`,
    });
  }
}

/**
 * Reject an identifier longer than `MAX_ID_LENGTH` UTF-16 code units (JavaScript
 * `string.length`). Called only where new data is written, never on a path that
 * reads, updates the status of, erases or deletes rows that already exist.
 */
function assertMaxLength(fields: readonly Field[]): void {
  const tooLong = fields.find(([, value]) => value.length > MAX_ID_LENGTH);
  if (tooLong !== undefined) {
    throw new ConvexError({
      code: "INVALID_ARGUMENT",
      message: `${tooLong[0]} must be at most ${MAX_ID_LENGTH} UTF-16 code units`,
    });
  }
}

/** Reject a variant set over `MAX_VARIANTS`, or with a variant key over `MAX_ID_LENGTH`, and a salt over it. */
function assertDefinitionSize(
  variants: readonly Variant[],
  salt: string,
): void {
  assertMaxLength([["salt", salt]]);
  if (variants.length > MAX_VARIANTS) {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      message: `an experiment has at most ${MAX_VARIANTS} variants`,
      reason: "too_many",
    });
  }
  for (const candidate of variants) {
    if (candidate.key.length > MAX_ID_LENGTH) {
      throw new ConvexError({
        code: "INVALID_VARIANTS",
        message: `variant keys must be at most ${MAX_ID_LENGTH} UTF-16 code units`,
        reason: "key_too_long",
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
      message: "an experiment needs at least one variant",
      reason: "empty",
    });
  }
  const seen = new Set<string>();
  for (const candidate of variants) {
    assertVariant(candidate, seen);
    seen.add(candidate.key);
  }
  // Each weight is finite, but their sum can still overflow and break pickVariant.
  const total = variants.reduce((sum, candidate) => sum + candidate.weight, 0);
  if (!Number.isFinite(total)) {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      message: "the sum of the variant weights must be a finite number",
      reason: "total_too_large",
    });
  }
}

/** Reject one variant: an empty key, a weight that is not positive and finite, or a key in `seen`. */
function assertVariant(candidate: Variant, seen: ReadonlySet<string>): void {
  if (candidate.key === "") {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      message: "variant keys must be non-empty",
      reason: "empty_key",
    });
  }
  if (!(candidate.weight > 0 && Number.isFinite(candidate.weight))) {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      key: candidate.key,
      message: `variant "${candidate.key}" weight must be a positive finite number`,
      reason: "non_positive_weight",
    });
  }
  if (seen.has(candidate.key)) {
    throw new ConvexError({
      code: "INVALID_VARIANTS",
      key: candidate.key,
      message: `duplicate variant key "${candidate.key}"`,
      reason: "duplicate_key",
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

/** One subject's rows in one experiment, as the `by_scope_experiment_subject` indexes key them. */
type SubjectKey = { experimentKey: string; scope: string; subjectRef: string };

/** One variant's tally row, as the `by_scope_experiment_variant` index keys it. */
type TallyKey = { experimentKey: string; scope: string; variant: string };

/** The tally row of one variant, or `null`. */
async function findTally(
  ctx: MutationCtx,
  tally: TallyKey,
): Promise<Doc<"variantTallies"> | null> {
  return await ctx.db
    .query("variantTallies")
    .withIndex("by_scope_experiment_variant", (q) =>
      q
        .eq("scope", tally.scope)
        .eq("experimentKey", tally.experimentKey)
        .eq("variant", tally.variant),
    )
    .unique();
}

/** Incrementally maintain the per-`(scope, experiment, variant)` tally row. */
async function bumpTally(
  ctx: MutationCtx,
  tally: TallyKey,
  delta: { assigned?: number; exposures?: number; subjects?: number },
): Promise<void> {
  const assigned = delta.assigned ?? 0;
  const subjects = delta.subjects ?? 0;
  const exposures = delta.exposures ?? 0;
  const row = await findTally(ctx, tally);
  await (row === null
    ? ctx.db.insert("variantTallies", {
        assigned,
        experimentKey: tally.experimentKey,
        exposures,
        scope: tally.scope,
        subjects,
        variant: tally.variant,
      })
    : ctx.db.patch("variantTallies", row._id, {
        assigned: row.assigned + assigned,
        exposures: row.exposures + exposures,
        subjects: row.subjects + subjects,
      }));
}

/** The subject's assignment row in one experiment, or `null`. */
async function findAssignment(
  ctx: MutationCtx,
  subject: SubjectKey,
): Promise<Doc<"assignments"> | null> {
  return await ctx.db
    .query("assignments")
    .withIndex("by_scope_experiment_subject", (q) =>
      q
        .eq("scope", subject.scope)
        .eq("experimentKey", subject.experimentKey)
        .eq("subjectRef", subject.subjectRef),
    )
    .unique();
}

/** The subject's exposure row in one experiment, or `null`. */
async function findExposure(
  ctx: MutationCtx,
  subject: SubjectKey,
): Promise<Doc<"exposures"> | null> {
  return await ctx.db
    .query("exposures")
    .withIndex("by_scope_experiment_subject", (q) =>
      q
        .eq("scope", subject.scope)
        .eq("experimentKey", subject.experimentKey)
        .eq("subjectRef", subject.subjectRef),
    )
    .unique();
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
  enrollment: { now: number; subjectRef: string },
): Promise<{ isNew: boolean; variant: string }> {
  const { now, subjectRef } = enrollment;
  const existing = await findAssignment(ctx, {
    experimentKey: experiment.key,
    scope: experiment.scope,
    subjectRef,
  });
  if (existing !== null) {
    return { isNew: false, variant: existing.variant };
  }
  assertMaxLength([["subjectRef", subjectRef]]);
  const variantKey = pickVariant(
    experiment.variants,
    hashSalt(experiment),
    subjectRef,
  );
  await ctx.db.insert("assignments", {
    assignedAt: now,
    experimentKey: experiment.key,
    scope: experiment.scope,
    subjectRef,
    variant: variantKey,
  });
  return { isNew: true, variant: variantKey };
}

/** True when two variant sets differ in key, weight, or order. */
function variantsChanged(
  a: readonly Variant[],
  b: readonly Variant[],
): boolean {
  return JSON.stringify(a) !== JSON.stringify(b);
}

/** The experiment row for `(scope, key)`, or `null`. */
async function findExperiment(
  ctx: MutationCtx,
  args: { key: string; scope: string },
): Promise<Doc<"experiments"> | null> {
  return await ctx.db
    .query("experiments")
    .withIndex("by_scope_key", (q) =>
      q.eq("scope", args.scope).eq("key", args.key),
    )
    .unique();
}

/** The arguments of `define`. */
type Definition = Pick<
  Doc<"experiments">,
  "key" | "salt" | "scope" | "status" | "variants"
>;

/** Insert a new experiment after the size checks that apply to new data. */
async function insertExperiment(
  ctx: MutationCtx,
  args: Definition,
): Promise<void> {
  assertMaxLength([
    ["scope", args.scope],
    ["key", args.key],
  ]);
  assertDefinitionSize(args.variants, args.salt);
  await ctx.db.insert("experiments", {
    createdAt: Date.now(),
    key: args.key,
    salt: args.salt,
    scope: args.scope,
    status: args.status,
    variants: args.variants,
  });
}

/**
 * Update an existing experiment: refuse while a delete is running, refuse a new
 * variant set or salt once a subject is assigned, then write what changed.
 */
async function updateExperiment(
  ctx: MutationCtx,
  existing: Doc<"experiments">,
  args: Definition,
): Promise<void> {
  if (existing.deleting === true) {
    throw new ConvexError({
      code: "EXPERIMENT_DELETING",
      message:
        "a deleteExperiment for this key is still running; define it again once getExperiment returns null",
    });
  }
  const definitionChanged =
    variantsChanged(existing.variants, args.variants) ||
    existing.salt !== args.salt;
  if (definitionChanged) {
    assertDefinitionSize(args.variants, args.salt);
    await assertUnassigned(ctx, args);
    await ctx.db.patch("experiments", existing._id, {
      salt: args.salt,
      status: args.status,
      variants: args.variants,
    });
  } else if (existing.status !== args.status) {
    await ctx.db.patch("experiments", existing._id, { status: args.status });
  }
}

/** Throw `EXPERIMENT_LOCKED` when any subject is assigned to the experiment. */
async function assertUnassigned(
  ctx: MutationCtx,
  args: { key: string; scope: string },
): Promise<void> {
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
    key: v.string(),
    salt: v.string(),
    scope: v.string(),
    status: experimentStatus,
    variants: v.array(variant),
  },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["scope", args.scope],
      ["key", args.key],
    ]);
    validateVariants(args.variants);
    const existing = await findExperiment(ctx, args);
    if (existing === null) {
      await insertExperiment(ctx, args);
      return { created: true };
    }
    await updateExperiment(ctx, existing, args);
    return { created: false };
  },
  returns: v.object({ created: v.boolean() }),
});

/**
 * Move an experiment to a new lifecycle `status`. Returns `false` when no
 * experiment exists for `(scope, key)`, `true` when it exists. Stopping an
 * experiment freezes enrollment (`assign` returns `{ variant: null }`) while
 * leaving recorded assignments and exposures intact. Applies no length limit, so
 * an experiment stored with a longer `scope` or `key` can still change status.
 */
export const setStatus = mutation({
  args: { key: v.string(), scope: v.string(), status: experimentStatus },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["scope", args.scope],
      ["key", args.key],
    ]);
    const existing = await findExperiment(ctx, args);
    if (existing === null) {
      return false;
    }
    if (existing.status !== args.status) {
      await ctx.db.patch("experiments", existing._id, { status: args.status });
    }
    return true;
  },
  returns: v.boolean(),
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
  args: { key: v.string(), scope: v.string(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["scope", args.scope],
      ["key", args.key],
      ["subjectRef", args.subjectRef],
    ]);
    const experiment = await findExperiment(ctx, args);
    if (experiment?.status !== "running") {
      return { variant: null };
    }
    const result = await ensureAssignment(ctx, experiment, {
      now: Date.now(),
      subjectRef: args.subjectRef,
    });
    if (result.isNew) {
      await bumpTally(
        ctx,
        { experimentKey: args.key, scope: args.scope, variant: result.variant },
        { assigned: 1 },
      );
    }
    return result;
  },
  returns: assignResult,
});

/**
 * Insert the subject's exposure row on first exposure, or add 1 to its `count`.
 * Returns `true` when this was the subject's first exposure.
 */
async function writeExposure(
  ctx: MutationCtx,
  subject: SubjectKey,
  exposure: { now: number; variant: string },
): Promise<boolean> {
  const existing = await findExposure(ctx, subject);
  if (existing === null) {
    await ctx.db.insert("exposures", {
      count: 1,
      experimentKey: subject.experimentKey,
      firstExposedAt: exposure.now,
      lastExposedAt: exposure.now,
      scope: subject.scope,
      subjectRef: subject.subjectRef,
      variant: exposure.variant,
    });
    return true;
  }
  await ctx.db.patch("exposures", existing._id, {
    count: existing.count + 1,
    lastExposedAt: exposure.now,
  });
  return false;
}

/**
 * Record one exposure and bump the variant tally to match: `exposures` always,
 * `subjects` on the subject's first exposure, `assigned` when `isNew`.
 */
async function recordExposure(
  ctx: MutationCtx,
  subject: SubjectKey,
  exposure: { isNew: boolean; now: number; variant: string },
): Promise<void> {
  const firstExposure = await writeExposure(ctx, subject, exposure);
  await bumpTally(
    ctx,
    {
      experimentKey: subject.experimentKey,
      scope: subject.scope,
      variant: exposure.variant,
    },
    {
      assigned: exposure.isNew ? 1 : 0,
      exposures: 1,
      subjects: firstExposure ? 1 : 0,
    },
  );
}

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
  args: { key: v.string(), scope: v.string(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["scope", args.scope],
      ["key", args.key],
      ["subjectRef", args.subjectRef],
    ]);
    const experiment = await findExperiment(ctx, args);
    if (experiment?.status !== "running") {
      return { variant: null };
    }
    const now = Date.now();
    const { isNew, variant: variantKey } = await ensureAssignment(
      ctx,
      experiment,
      { now, subjectRef: args.subjectRef },
    );
    await recordExposure(
      ctx,
      {
        experimentKey: args.key,
        scope: args.scope,
        subjectRef: args.subjectRef,
      },
      { isNew, now, variant: variantKey },
    );
    return { variant: variantKey };
  },
  returns: exposureResult,
});

/** Delete the subject's assignment and take 1 off its variant's `assigned`. True if there was one. */
async function forgetAssignment(
  ctx: MutationCtx,
  subject: SubjectKey,
): Promise<boolean> {
  const assignment = await findAssignment(ctx, subject);
  if (assignment === null) {
    return false;
  }
  await bumpTally(
    ctx,
    {
      experimentKey: subject.experimentKey,
      scope: subject.scope,
      variant: assignment.variant,
    },
    { assigned: -1 },
  );
  await ctx.db.delete("assignments", assignment._id);
  return true;
}

/** Delete the subject's exposure row and take it off its variant's tally. True if there was one. */
async function forgetExposure(
  ctx: MutationCtx,
  subject: SubjectKey,
): Promise<boolean> {
  const exposure = await findExposure(ctx, subject);
  if (exposure === null) {
    return false;
  }
  await bumpTally(
    ctx,
    {
      experimentKey: subject.experimentKey,
      scope: subject.scope,
      variant: exposure.variant,
    },
    { exposures: -exposure.count, subjects: -1 },
  );
  await ctx.db.delete("exposures", exposure._id);
  return true;
}

/**
 * Erase a subject's footprint in one experiment — their assignment and exposure
 * rows — decrementing the variant tallies accordingly. The GDPR right-to-erasure
 * primitive for a `subjectRef` that maps to a person. Returns `true` if anything
 * was deleted. Loop over `listExperiments` to erase a subject across a scope.
 * Applies no length limit, so rows stored with a longer `subjectRef` can be erased.
 */
export const forgetSubject = mutation({
  args: { key: v.string(), scope: v.string(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["scope", args.scope],
      ["key", args.key],
      ["subjectRef", args.subjectRef],
    ]);
    const subject = {
      experimentKey: args.key,
      scope: args.scope,
      subjectRef: args.subjectRef,
    };
    const forgotAssignment = await forgetAssignment(ctx, subject);
    const forgotExposure = await forgetExposure(ctx, subject);
    return forgotAssignment || forgotExposure;
  },
  returns: v.boolean(),
});

/**
 * Delete an experiment and all its data — the definition, every assignment,
 * exposure, and tally row. Bounded: removes up to `batch` rows per table per pass
 * and self-reschedules until the children are drained, then deletes the definition.
 * Until then the definition is marked `deleting`, so `define` refuses it.
 * Idempotent and safe to call on an absent experiment. Returns the rows removed
 * this pass. Applies no length limit, so an experiment stored with a longer `scope`
 * or `key` can be deleted.
 */
export const deleteExperiment = mutation({
  args: { batch: v.number(), key: v.string(), scope: v.string() },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["scope", args.scope],
      ["key", args.key],
    ]);
    if (
      !Number.isFinite(args.batch) ||
      !Number.isInteger(args.batch) ||
      args.batch < 1 ||
      args.batch > 500
    ) {
      throw new ConvexError({
        code: "INVALID_BATCH",
        message: "batch must be an integer between 1 and 500",
      });
    }
    return await deletePass(ctx, args);
  },
  returns: v.number(),
});

/**
 * A rescheduled `deleteExperiment` pass, pinned to the definition the delete
 * started on (`experimentId`, or `null` when there was none). It does nothing when
 * the `(scope, key)` row is no longer that definition: another chain finished the
 * delete, and a newer definition (with its own data) must not be touched.
 */
export const deleteExperimentPass = internalMutation({
  args: {
    batch: v.number(),
    experimentId: v.union(v.id("experiments"), v.null()),
    key: v.string(),
    scope: v.string(),
  },
  handler: async (ctx, args) => deletePass(ctx, args, args.experimentId),
  returns: v.number(),
});

/**
 * One delete pass. `pinned` is the definition id a rescheduled pass belongs to
 * (`undefined` for the host's call, which deletes whatever the key holds now).
 */
async function deletePass(
  ctx: MutationCtx,
  args: { batch: number; key: string; scope: string },
  pinned?: Id<"experiments"> | null,
): Promise<number> {
  const definition = await findExperiment(ctx, args);
  const current = definition === null ? null : definition._id;
  if (pinned !== undefined && pinned !== current) {
    return 0;
  }
  const removed = [
    await deleteAssignments(ctx, args),
    await deleteExposures(ctx, args),
    await deleteTallies(ctx, args),
  ];
  if (removed.includes(args.batch)) {
    // Mark the definition so `define` refuses it until the last pass deletes it;
    // otherwise a re-definition would be wiped by the passes still pending.
    if (definition !== null && definition.deleting !== true) {
      await ctx.db.patch("experiments", definition._id, { deleting: true });
    }
    // Pin the next pass to this definition, so a pass left over from a second
    // chain never deletes a definition created after this one is gone.
    await ctx.scheduler.runAfter(0, internal.mutations.deleteExperimentPass, {
      batch: args.batch,
      experimentId: current,
      key: args.key,
      scope: args.scope,
    });
  } else if (definition !== null) {
    await ctx.db.delete("experiments", definition._id);
  }
  return removed.reduce((sum, count) => sum + count, 0);
}

/** Delete up to `batch` assignment rows of the experiment. Returns the count. */
async function deleteAssignments(
  ctx: MutationCtx,
  args: { batch: number; key: string; scope: string },
): Promise<number> {
  const rows = await ctx.db
    .query("assignments")
    .withIndex("by_scope_experiment_subject", (q) =>
      q.eq("scope", args.scope).eq("experimentKey", args.key),
    )
    .take(args.batch);
  for (const row of rows) {
    await ctx.db.delete("assignments", row._id);
  }
  return rows.length;
}

/** Delete up to `batch` exposure rows of the experiment. Returns the count. */
async function deleteExposures(
  ctx: MutationCtx,
  args: { batch: number; key: string; scope: string },
): Promise<number> {
  const rows = await ctx.db
    .query("exposures")
    .withIndex("by_scope_experiment", (q) =>
      q.eq("scope", args.scope).eq("experimentKey", args.key),
    )
    .take(args.batch);
  for (const row of rows) {
    await ctx.db.delete("exposures", row._id);
  }
  return rows.length;
}

/** Delete up to `batch` tally rows of the experiment. Returns the count. */
async function deleteTallies(
  ctx: MutationCtx,
  args: { batch: number; key: string; scope: string },
): Promise<number> {
  const rows = await ctx.db
    .query("variantTallies")
    .withIndex("by_scope_experiment", (q) =>
      q.eq("scope", args.scope).eq("experimentKey", args.key),
    )
    .take(args.batch);
  for (const row of rows) {
    await ctx.db.delete("variantTallies", row._id);
  }
  return rows.length;
}
