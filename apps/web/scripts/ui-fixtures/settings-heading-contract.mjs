import assert from "node:assert/strict";

// Validate the real shell's mobile navigation label against the page's own h1.
// A navigation label is not a substitute for a visible semantic page heading.
export async function assertSettingsHeading(
  page,
  viewport,
  title,
  navigationTitle = "Settings",
) {
  const result = await page.evaluate(
    `(()=>{const main=document.querySelector("main"), nav=main.querySelector('[aria-label="Open settings navigation"]')?.parentElement, heading=[...main.querySelectorAll("h1")].map(h=>({text:h.textContent.trim(),visible:!!h.getClientRects().length,hidden:!!h.closest('[aria-hidden="true"]')}));return {heading, navTitle:nav?.querySelector("span")?.textContent.trim(), navVisible:!!nav?.getClientRects().length};})()`,
  );
  assert.deepEqual(
    result.heading,
    [{ text: title, visible: true, hidden: false }],
    "One visible semantic page heading",
  );
  assert.equal(
    result.navVisible,
    viewport.mobile,
    "Navigation header must be mobile-only",
  );
  if (viewport.mobile)
    assert.equal(
      result.navTitle,
      navigationTitle,
      "Navigation label must not duplicate the current page heading",
    );
}

export async function assertSettingsNavigationLabel(
  page,
  viewport,
  navigationTitle,
) {
  const result = await page.evaluate(
    `(()=>{const nav=document.querySelector('main [aria-label="Open settings navigation"]')?.parentElement;return {text:nav?.querySelector("span")?.textContent.trim(),visible:!!nav?.getClientRects().length};})()`,
  );
  assert.equal(result.visible, viewport.mobile);
  if (viewport.mobile) assert.equal(result.text, navigationTitle);
}
