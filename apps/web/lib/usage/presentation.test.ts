import { expect, test } from "bun:test";
import { deriveUsagePresentation } from "./presentation";

const state = {
  hasSelectedData: false,
  loadingSelected: false,
  selectedError: true,
  hasFullData: false,
  loadingFull: false,
};

test("failed initial request shows unavailable rather than computed zero usage", () => {
  expect(deriveUsagePresentation(state)).toEqual({
    unavailable: true,
    stale: false,
    activityUnavailable: true,
  });
});

test("refresh failure retains previously loaded measurements with stale notice", () => {
  expect(
    deriveUsagePresentation({
      ...state,
      hasSelectedData: true,
      hasFullData: true,
    }),
  ).toEqual({ unavailable: false, stale: true, activityUnavailable: false });
});

test("successful empty measurements are valid data, not unavailable", () => {
  expect(
    deriveUsagePresentation({
      ...state,
      selectedError: false,
      hasSelectedData: true,
      hasFullData: true,
    }),
  ).toEqual({ unavailable: false, stale: false, activityUnavailable: false });
});

test("filtered data does not imply full activity history is available", () => {
  expect(
    deriveUsagePresentation({
      ...state,
      selectedError: false,
      hasSelectedData: true,
    }),
  ).toEqual({ unavailable: false, stale: false, activityUnavailable: true });
});

test("initial loading is not presented as unavailable", () => {
  expect(
    deriveUsagePresentation({
      ...state,
      selectedError: false,
      loadingSelected: true,
      loadingFull: true,
    }),
  ).toEqual({ unavailable: false, stale: false, activityUnavailable: false });
});
