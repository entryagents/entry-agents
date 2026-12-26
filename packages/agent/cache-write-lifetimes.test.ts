import { expect, test } from "bun:test";
import {
  extractCacheWriteDetails,
  validateCacheWriteDetails,
} from "./cache-write-lifetimes";

const native = {
  cache_creation_input_tokens: 2000,
  cache_creation: {
    ephemeral_5m_input_tokens: 500,
    ephemeral_1h_input_tokens: 1500,
  },
};
const details = { "5m": 500, "1h": 1500 };
test("native complete provider TTL split matches aggregate, aliases do not double count", () => {
  expect(
    extractCacheWriteDetails(
      { raw: native },
      { anthropic: { usage: native } },
      2000,
    ),
  ).toEqual(details);
  expect(
    extractCacheWriteDetails(
      {
        raw: {
          input_tokens_details: {
            cache_write_tokens: 2000,
            cache_write_tokens_details: {
              ttl_30m_tokens: 500,
              ttl_12h_tokens: 1500,
            },
          },
        },
      },
      undefined,
      2000,
    ),
  ).toEqual({ "30m": 500, "12h": 1500 });
});
test("missing, invalid, conflicting, over-total or partial details fail closed", () => {
  expect(
    extractCacheWriteDetails(
      { raw: { cache_creation_input_tokens: 2000 } },
      undefined,
      2000,
    ),
  ).toBeUndefined();
  expect(
    extractCacheWriteDetails({ raw: native }, undefined, 1500),
  ).toBeUndefined();
  expect(
    extractCacheWriteDetails(
      {
        raw: { ...native, cache_creation: { ephemeral_5m_input_tokens: 500 } },
      },
      undefined,
      2000,
    ),
  ).toBeUndefined();
  expect(
    extractCacheWriteDetails(
      { raw: native },
      { gateway: { cacheWriteDetails: { "5m": 1500, "1h": 500 } } },
      2000,
    ),
  ).toBeUndefined();
  expect(
    extractCacheWriteDetails(
      {
        raw: native,
        inputTokens: 3000,
        inputTokenDetails: { cacheReadTokens: 2000 },
      },
      undefined,
      2000,
    ),
  ).toBeUndefined();
  expect(
    validateCacheWriteDetails({ "5m": 500, "1h": 1500, "12h": 0 }, 2000),
  ).toBeUndefined();
  expect(
    validateCacheWriteDetails({ "5m": 500.5, "1h": 1499.5 }, 2000),
  ).toBeUndefined();
  expect(
    extractCacheWriteDetails({ raw: { logs: native } }, undefined, 2000),
  ).toBeUndefined();
});
