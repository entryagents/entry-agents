import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CloudSkyBackdrop } from "./cloud-sky-backdrop";

test("server backdrop includes both selected-theme photos and decorative canvas without browser globals", () => {
  for (const variant of ["hero", "closing", "login"] as const) {
    const html = renderToStaticMarkup(<CloudSkyBackdrop variant={variant} />);
    expect(html).toInclude("hero-cloud-light.jpg");
    expect(html).toInclude("hero-cloud-dark.jpg");
    expect(html).toInclude("<canvas");
    expect(html).toInclude('aria-hidden="true"');
  }
});
