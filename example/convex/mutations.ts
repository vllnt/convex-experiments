import { v } from "convex/values";

import { mutation } from "./_generated/server";
import { emptyScoped, experiments, scoped } from "./clients";
import {
  assignResult,
  exposureResult,
  statusArgument,
  variantArgument,
} from "./validators";

/** Full-options define — exercises explicit `scope`, `salt`, `status`. */
export const define = mutation({
  args: {
    key: v.string(),
    salt: v.optional(v.string()),
    scope: v.optional(v.string()),
    status: v.optional(statusArgument),
    variants: variantArgument,
  },
  handler: (ctx, a) =>
    experiments.define(ctx, a.key, {
      variants: a.variants,
      ...(a.scope === undefined ? {} : { scope: a.scope }),
      ...(a.salt === undefined ? {} : { salt: a.salt }),
      ...(a.status === undefined ? {} : { status: a.status }),
    }),
  returns: v.object({ created: v.boolean() }),
});

/** Minimal define — omits salt/status/scope to exercise the client defaults. */
export const defineDefaults = mutation({
  args: { key: v.string(), variants: variantArgument },
  handler: (ctx, a) => experiments.define(ctx, a.key, { variants: a.variants }),
  returns: v.object({ created: v.boolean() }),
});

export const setStatus = mutation({
  args: {
    key: v.string(),
    scope: v.optional(v.string()),
    status: statusArgument,
  },
  handler: (ctx, a) => experiments.setStatus(ctx, a.key, a.status, a.scope),
  returns: v.boolean(),
});

export const assign = mutation({
  args: {
    key: v.string(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) => experiments.assign(ctx, a.key, a.subjectRef, a.scope),
  returns: assignResult,
});

export const logExposure = mutation({
  args: {
    key: v.string(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    experiments.logExposure(ctx, a.key, a.subjectRef, a.scope),
  returns: exposureResult,
});

export const forgetSubject = mutation({
  args: {
    key: v.string(),
    scope: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    experiments.forgetSubject(ctx, a.key, a.subjectRef, a.scope),
  returns: v.boolean(),
});

/** Full-options deleteExperiment — exercises explicit scope + batch. */
export const deleteExperiment = mutation({
  args: {
    batch: v.optional(v.number()),
    key: v.string(),
    scope: v.optional(v.string()),
  },
  handler: (ctx, a) =>
    experiments.deleteExperiment(ctx, a.key, {
      ...(a.scope === undefined ? {} : { scope: a.scope }),
      ...(a.batch === undefined ? {} : { batch: a.batch }),
    }),
  returns: v.number(),
});

/** Minimal deleteExperiment — omits scope + batch to exercise the default batch. */
export const deleteExperimentDefaults = mutation({
  args: { key: v.string() },
  handler: (ctx, a) => experiments.deleteExperiment(ctx, a.key),
  returns: v.number(),
});

/**
 * Scoped-client variants — exercise the `defaultScope` / `defaultStatus` defaults
 * (define lands in `"tenant"` as `"draft"`; assign there reads the same scope).
 */
export const defineScoped = mutation({
  args: { key: v.string(), variants: variantArgument },
  handler: (ctx, a) => scoped.define(ctx, a.key, { variants: a.variants }),
  returns: v.object({ created: v.boolean() }),
});

export const assignScoped = mutation({
  args: { key: v.string(), subjectRef: v.string() },
  handler: (ctx, a) => scoped.assign(ctx, a.key, a.subjectRef),
  returns: assignResult,
});

export const setStatusScoped = mutation({
  args: { key: v.string(), status: statusArgument },
  handler: (ctx, a) => scoped.setStatus(ctx, a.key, a.status),
  returns: v.boolean(),
});

export const defineEmptyScope = mutation({
  args: { key: v.string(), variants: variantArgument },
  handler: (ctx, a) => emptyScoped.define(ctx, a.key, { variants: a.variants }),
  returns: v.object({ created: v.boolean() }),
});

export const assignEmptyScope = mutation({
  args: { key: v.string(), subjectRef: v.string() },
  handler: (ctx, a) => emptyScoped.assign(ctx, a.key, a.subjectRef),
  returns: assignResult,
});

/**
 * Host-side conversion recorder — writes to the host's own `conversions` table
 * (outside the component sandbox), keyed by the variant the component assigned.
 * Demonstrates the measurement boundary: the host owns the outcome metric.
 */
export const recordConversion = mutation({
  args: { key: v.string(), subjectRef: v.string() },
  handler: async (ctx, a) => {
    const assignment = await experiments.getAssignment(
      ctx,
      a.key,
      a.subjectRef,
    );
    if (assignment === null) {
      return null;
    }
    await ctx.db.insert("conversions", {
      subjectRef: a.subjectRef,
      variant: assignment.variant,
    });
    return assignment.variant;
  },
  returns: v.union(v.null(), v.string()),
});
