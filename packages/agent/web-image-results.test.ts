import { expect, test } from "bun:test";
import {
  parseExaImageResults,
  publicImageSourceUrl,
  MAX_WEB_IMAGE_RESULTS,
  isExternalImagePreviewUrl,
} from "./web-image-results";
test("public-looking HTTPS raster URL policy refuses unsafe and non-raster source strings", () => {
  for (const url of [
    "http://images.example.com/a.png",
    "https://127.0.0.1/a.png",
    "https://[::1]/a.png",
    "https://localhost/a.png",
    "https://inside.local/a.png",
    "https://home.arpa/a.png",
    "https://secret.example.com:8443/a.png",
    "https://user:pass@images.example.com/a.png",
    "https://images.example.com/a.svg",
    "https://images.example.com/a.png?token=secret",
    "https://images.example.com/a.png?x-goog-signature=secret",
    "https://images.example.com/a.png?x-amz-credential=secret",
    "https://images.example.com/a.png?sig=secret",
    "data:image/png;base64,AAA",
    "https://images.example.com/a.php",
  ])
    expect(publicImageSourceUrl(url, true)).toBeUndefined();
  expect(publicImageSourceUrl("https://images.example.com/a.png", true)).toBe(
    "https://images.example.com/a.png",
  );
  expect(publicImageSourceUrl("https://source.example.com/article")).toBe(
    "https://source.example.com/article",
  );
});
test("bounded real image metadata deduplicates and keeps exact provider source", () => {
  const payload = {
    results: [
      {
        url: "https://source.example.com/article",
        title: "SECRET",
        image: "https://images.example.com/og.png",
        extras: {
          richImageLinks: [
            { url: "https://images.example.com/a.png", alt: "SECRET" },
            { url: "https://other.example.com/second.jpg", alt: "Picture" },
          ],
          imageLinks: [
            "https://images.example.com/a.png",
            ...Array.from(
              { length: 20 },
              (_, i) => `https://images.example.com/${i}.png`,
            ),
          ],
        },
      },
    ],
  };
  const images = parseExaImageResults(payload, (value) =>
    value.includes("SECRET"),
  );
  expect(images).toHaveLength(MAX_WEB_IMAGE_RESULTS);
  expect(images[0]).toEqual({
    imageUrl: "https://images.example.com/a.png",
    sourcePageUrl: "https://source.example.com/article",
    sourceTitle: "source.example.com",
  });
  expect(images[1]?.alt).toBe("Picture");
  expect(images.some((i) => i.imageUrl.endsWith("og.png"))).toBe(false);
  expect(
    parseExaImageResults(
      {
        results: [
          {
            url: "https://source.example.com/article",
            extras: {
              richImageLinks: [
                null,
                { url: "https://images.example.com/secret.png" },
              ],
            },
          },
        ],
      },
      (v) => v.includes("secret"),
    ),
  ).toEqual([]);
});

test("remote preview excludes current browser origin and waits for a browser origin", () => {
  const src = "https://entry-agents.dev/image.png";
  expect(isExternalImagePreviewUrl(src, "https://entry-agents.dev")).toBe(
    false,
  );
  expect(isExternalImagePreviewUrl(src, undefined)).toBe(false);
  expect(
    isExternalImagePreviewUrl(
      "https://publisher.example.com/image.png",
      "https://entry-agents.dev",
    ),
  ).toBe(true);
});

test("direct raster search hits are not source pages even when extras repeat that URL", () => {
  const image = "https://images.example.com/direct.jpeg";
  const valid = "https://source.example.com/gallery";
  expect(
    parseExaImageResults(
      {
        results: [
          { url: image, extras: { imageLinks: [image] } },
          { url: valid, extras: { imageLinks: [image] } },
        ],
      },
      () => false,
    ),
  ).toEqual([
    {
      imageUrl: image,
      sourcePageUrl: valid,
      sourceTitle: "source.example.com",
    },
  ]);
});
