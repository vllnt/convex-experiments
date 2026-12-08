/**
 * Tests for the optional `./react` front-tooling layer. Each hook is rendered once by
 * real React (`react-dom/server`, no DOM needed). `convex/react` is mocked so the hooks
 * are exercised as thin pass-throughs to `useQuery`.
 */

import { createElement } from "react";

import { useQuery } from "convex/react";
import type { FunctionReference } from "convex/server";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";

import type { Assignment, VariantResult } from "../client/types.js";

import { useAssignment, useExperimentResults, useVariant } from "./index.js";

vi.mock("convex/react", () => ({ useQuery: vi.fn() }));
const useQueryMock = vi.mocked(useQuery);

/** Renders `callback` inside a component and returns what it returned. */
function renderHook<T>(callback: () => T): { result: { current: T } } {
  const result = {} as { current: T };
  function Probe(): null {
    result.current = callback();
    // eslint-disable-next-line unicorn/no-null -- a React component renders nothing by returning null
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return { result };
}

const peekRef = "experiments.peek" as unknown as FunctionReference<
  "query",
  "public",
  { key: string; scope?: string; subjectRef: string },
  { variant: null | string }
>;
const assignmentRef =
  "experiments.getAssignment" as unknown as FunctionReference<
    "query",
    "public",
    { key: string; scope?: string; subjectRef: string },
    Assignment | null
  >;
const resultsRef = "experiments.results" as unknown as FunctionReference<
  "query",
  "public",
  { key: string; scope?: string },
  VariantResult[]
>;

describe("useVariant", () => {
  test("returns undefined while loading", () => {
    // eslint-disable-next-line unicorn/no-useless-undefined -- mockReturnValue requires its argument; without it the call does not type-check
    useQueryMock.mockReturnValue(undefined);
    const { result } = renderHook(() =>
      useVariant(peekRef, { key: "exp", subjectRef: "u1" }),
    );
    expect(useQueryMock).toHaveBeenCalledWith(peekRef, {
      key: "exp",
      subjectRef: "u1",
    });
    expect(result.current).toBeUndefined();
  });

  test("returns the variant key when enrolled", () => {
    useQueryMock.mockReturnValue({ variant: "treatment" });
    const { result } = renderHook(() =>
      useVariant(peekRef, { key: "exp", subjectRef: "u1" }),
    );
    expect(result.current).toBe("treatment");
  });

  test("returns null when not enrolled", () => {
    // eslint-disable-next-line unicorn/no-null -- peek returns { variant: null } when the subject is not enrolled
    useQueryMock.mockReturnValue({ variant: null });
    const { result } = renderHook(() =>
      useVariant(peekRef, { key: "exp", subjectRef: "u1" }),
    );
    expect(result.current).toBeNull();
  });
});

describe("useAssignment", () => {
  test("forwards to useQuery and returns its data", () => {
    const data: Assignment = { assignedAt: 1, variant: "control" };
    useQueryMock.mockReturnValue(data);
    const { result } = renderHook(() =>
      useAssignment(assignmentRef, { key: "exp", subjectRef: "u1" }),
    );
    expect(result.current).toBe(data);
  });

  test("returns undefined while loading and null when not enrolled", () => {
    // eslint-disable-next-line unicorn/no-useless-undefined -- mockReturnValue requires its argument; without it the call does not type-check
    useQueryMock.mockReturnValue(undefined);
    const args = { key: "exp", scope: "tenant", subjectRef: "u1" };
    const loading = renderHook(() => useAssignment(assignmentRef, args));
    expect(loading.result.current).toBeUndefined();
    expect(useQueryMock).toHaveBeenLastCalledWith(assignmentRef, args);
    // eslint-disable-next-line unicorn/no-null -- getAssignment returns null when the subject is not enrolled
    useQueryMock.mockReturnValue(null);
    const none = renderHook(() => useAssignment(assignmentRef, args));
    expect(none.result.current).toBeNull();
  });
});

describe("useExperimentResults", () => {
  test("returns undefined while loading and passes args through, including scope", () => {
    // eslint-disable-next-line unicorn/no-useless-undefined -- mockReturnValue requires its argument; without it the call does not type-check
    useQueryMock.mockReturnValue(undefined);
    const args = { key: "exp", scope: "tenant" };
    const { result } = renderHook(() => useExperimentResults(resultsRef, args));
    expect(result.current).toBeUndefined();
    expect(useQueryMock).toHaveBeenLastCalledWith(resultsRef, args);
  });

  test("forwards to useQuery and returns its data", () => {
    const data: VariantResult[] = [
      { assigned: 1, exposures: 2, subjects: 1, variant: "control", weight: 1 },
    ];
    useQueryMock.mockReturnValue(data);
    const { result } = renderHook(() =>
      useExperimentResults(resultsRef, { key: "exp" }),
    );
    expect(result.current).toBe(data);
  });
});
