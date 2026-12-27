# Entry workspace interaction principles

Entry should feel like a coherent tool for doing serious work, not a collection of independent template screens. The conversation, files and preview are the product. UI chrome should help navigate or act, not compete with the work.

## Direction

- Retain the existing light/dark theme tokens and restrained neutral surfaces. Use a color only when it conveys state; don't use decorative gradients, extra shadows, or nested cards to manufacture hierarchy.
- Keep the same chat shell, message rendering, composer and workspace controls for interactive chat, PR review and automation. Managed provenance lives in the shared chat menu; completed review history remains read-only.
- Stable layout beats animated substitution. The sidebar's title/status never changes position when the overflow menu is opened. Show one obvious primary action and move secondary actions into a consistent menu.
- Use the actual available panel width for responsive decisions. Opening a desktop workspace rail can leave a phone-width composer. Reserve room for overflow and status controls, and let content reflow rather than clip.
- Keep safety and financial decisions legible: disabled or gated drafts retain their text; workspace admission is a neutral operational status, not an upgrade pitch. Show the selected duration and actual price where a purchase is initiated, including short viewports.
- Aim for 44px touch targets on primary controls and 28–36px dense desktop controls. Keep keyboard focus apparent. Use readable icon labels or accessible names for icon-only actions.

References: [Linear's design refresh](https://linear.app/now/behind-the-latest-design-refresh) (consistent navigation, calmer hierarchy); [GitHub Primer ActionList](https://primer.style/product/components/action-list/guidelines/) (touch-adaptive menu/list patterns); [WCAG 2.2](https://www.w3.org/TR/WCAG22/) (target size and reflow).

## Verification matrix

When changing workspace chrome, test light and dark, 320/360/390px mobile widths, 768–1024px tablet/laptop widths and 1440px desktop with workspace open and closed. Verify independently at a 390px desktop composer width. Include long labels, long chat titles, high token counts, simultaneous queued and inbox messages, active agent runs, gated drafts, archived/read-only review history, short landscape purchase dialogs, and keyboard-only navigation. Check that no status, price, or essential control becomes hidden or unclickable.

Use fabricated/local fixtures when verifying layout; don't spend model or sandbox credits or read customer chats for design testing. Use real components and compiled app styles for visual regression evidence. A component screenshot is not an end-to-end authenticated production test.
