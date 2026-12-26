import { mock } from "bun:test";

// The isolated runner executes unit tests on Bun/Node, not in a
// Next.js Client Component bundle. Mock Next's server-only sentinel before
// static imports so legitimate server route tests load their own fixtures.
// Production's Next compiler still enforces the server/client boundary.
mock.module("server-only", () => ({}));
