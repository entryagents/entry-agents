import { describe, expect, test } from "bun:test";
import { GET as getFull } from "../llms-full.txt/route";
import { GET } from "./route";

describe("public machine-readable pass policy", () => {
  test.each([GET, getFull])(
    "describes calendar months and early replacement",
    async (get) => {
      const response = get();
      const copy = await response.text();
      expect(response.headers.get("content-type")).toContain("text/plain");
      expect(copy).toContain("one UTC calendar month from confirmed payment");
      expect(copy).toContain(
        "replaces any existing pass period and unused pass credit",
      );
      expect(copy).toContain("purchased Extra Credits are kept");
      expect(copy).not.toMatch(
        /(?:7-day or 30-day|\/30d|\(30-day\)|30-day passes)/i,
      );
      expect(copy).toMatch(/(?:7 to 30 days|30-day snapshots)/);
    },
  );
});
