import { describe, expect, test } from "bun:test";
import { parseTwstalkerHtml } from "./x-lookup";

describe("x_lookup parseTwstalkerHtml", () => {
  test("extracts title, bio, and post blocks cleanly", () => {
    const html = `
      <html>
        <head>
          <title>ONE_SHOT_SX (@ONE_SHOT_SX) | TwStalker</title>
          <meta name="description" content="Full-time vibecoder building Entry Agents." />
        </head>
        <body>
          <div class="activity-descp"><p>Shipped Plan Mode v2 on Entry Agents today!</p></div>
          <div class="activity-descp"><p>Cloud coding agents shouldn't cost $60/mo + a separate VM bill.</p></div>
        </body>
      </html>
    `;

    const parsed = parseTwstalkerHtml(
      html,
      "ONE_SHOT_SX",
      "https://x.twstalker.com/ONE_SHOT_SX",
      10,
    );

    expect(parsed.success).toBe(true);
    expect(parsed.title).toContain("ONE_SHOT_SX");
    expect(parsed.bio).toBe("Full-time vibecoder building Entry Agents.");
    expect(parsed.posts.length).toBe(2);
    expect(parsed.posts[0]).toContain("Plan Mode v2");
  });
});
