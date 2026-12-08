import { Experiments } from "../../src/client";

import { components } from "./_generated/api";

/**
 * Host-app wrappers. The host owns auth: resolve identity here, then pass an
 * opaque `subjectRef` (and optional `scope`) into the experiments client. Time is
 * server-sourced inside the component — there is no `now` override to pass.
 */
export const experiments = new Experiments(components.experiments);

/**
 * A second client with non-default options — exercises the client `defaultScope`
 * / `defaultStatus` branches (defines into a `"tenant"` scope as `"draft"`).
 */
export const scoped = new Experiments(components.experiments, {
  defaultScope: "tenant",
  defaultStatus: "draft",
});

/** A client misconfigured with an empty `defaultScope`; its mutations are rejected. */
export const emptyScoped = new Experiments(components.experiments, {
  defaultScope: "",
});
