import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BetaBadge, Logo } from "./logo";

test("the default brand remains unlabelled to avoid a second badge in the footer", () => {
  const html = renderToStaticMarkup(<Logo />);
  expect(html).toInclude("Entry Agents");
  expect(html).not.toInclude("Beta");
});

test("the public brand announces exactly one visible Beta label", () => {
  const html = renderToStaticMarkup(<Logo showBeta />);
  expect(html).toInclude("Entry Agents");
  expect(html.match(/>Beta</g)).toHaveLength(1);
  expect(html).toInclude("min-[420px]:flex-row");
  expect(html).not.toInclude('aria-label="Entry Agents"');
});

test("the standalone marker uses visible text rather than a color-only signal", () => {
  const html = renderToStaticMarkup(<BetaBadge />);
  expect(html).toInclude(">Beta<");
  expect(html).not.toInclude('aria-hidden="true"');
});
