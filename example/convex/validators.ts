/** Return and argument validators shared by the example app's functions. */
import { v } from "convex/values";

export const variantArgument = v.array(
  v.object({ key: v.string(), weight: v.number() }),
);
export const statusArgument = v.union(
  v.literal("draft"),
  v.literal("running"),
  v.literal("stopped"),
);
export const assignResult = v.union(
  v.object({ variant: v.null() }),
  v.object({ isNew: v.boolean(), variant: v.string() }),
);
export const exposureResult = v.union(
  v.object({ variant: v.null() }),
  v.object({ variant: v.string() }),
);
export const experimentDefinition = v.union(
  v.null(),
  v.object({
    createdAt: v.number(),
    key: v.string(),
    salt: v.string(),
    scope: v.string(),
    status: statusArgument,
    variants: variantArgument,
  }),
);
export const assignmentProjection = v.union(
  v.null(),
  v.object({ assignedAt: v.number(), variant: v.string() }),
);
export const variantResults = v.array(
  v.object({
    assigned: v.number(),
    exposures: v.number(),
    subjects: v.number(),
    variant: v.string(),
    weight: v.number(),
  }),
);
export const experimentList = v.array(
  v.object({
    createdAt: v.number(),
    key: v.string(),
    salt: v.string(),
    scope: v.string(),
    status: statusArgument,
    variants: variantArgument,
  }),
);
