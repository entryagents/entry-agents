# Entry workspace interaction principles

Entry should feel like a coherent tool for doing serious work, not a collection of independent template screens. The conversation, files and preview are the product. UI chrome should help navigate or act, not compete with the work.

## Direction

- Retain the existing light/dark theme tokens and restrained neutral surfaces. Use a color only when it conveys state; don't use decorative gradients, extra shadows, or nested cards to manufacture hierarchy.
- Keep the same chat shell, message rendering, composer and workspace controls for interactive chat, PR review and automation. Managed provenance lives in the shared chat menu; completed review history remains read-only.
- Stable layout beats animated substitution. The sidebar's title/status never changes position when the overflow menu is opened. Show one obvious primary action and move secondary actions into a consistent menu.
- Use the actual available panel width for responsive decisions. Opening a desktop workspace rail can leave a phone-width composer. Reserve room for overflow and status controls. In the composer, progressively shorten labels before reflowing controls into a second row. Retain the 20px Sable surface and compact single-line toolbar chosen in #112, #125 and #254; do not replace that identity without explicit review.
- Keep safety and financial decisions legible: disabled or gated drafts retain their text; workspace admission is a neutral operational status, not an upgrade pitch. Show the selected duration and actual price where a purchase is initiated, including short viewports.
- Aim for 44px touch targets on standalone primary controls. Dense composer controls remain 28–32px with at least 24px hit targets, adequate separation and visible focus; never apply a blanket 44px minimum to every toolbar button. Keep keyboard focus apparent. Use readable icon labels or accessible names for icon-only actions.

References: [Linear's design refresh](https://linear.app/now/behind-the-latest-design-refresh) (consistent navigation, calmer hierarchy); [GitHub Primer ActionList](https://primer.style/product/components/action-list/guidelines/) (touch-adaptive menu/list patterns); [WCAG 2.2](https://www.w3.org/TR/WCAG22/) (target size and reflow).

## Verification matrix

When changing workspace chrome, test light and dark, 320/360/390px mobile widths, 768–1024px tablet/laptop widths and 1440px desktop with workspace open and closed. Verify independently at a 390px desktop composer width. For a one-line draft with no extra content, compare the actual toolbar/card height against the pre-#613 Sable baseline (40px toolbar, 84px card); target 84–90px at 320/375px and split widths, without fixed card height or clipping multiline input. Include long labels, long chat titles, high token counts, simultaneous queued and inbox messages, active agent runs, gated drafts, archived/read-only review history, short landscape purchase dialogs, and keyboard-only navigation. Check that no status, price, or essential control becomes hidden or unclickable.

Use fabricated/local fixtures when verifying layout; don't spend model or sandbox credits or read customer chats for design testing. Use real components and compiled app styles for visual regression evidence. A component screenshot is not an end-to-end authenticated production test.

## Composer decisions to preserve

These are product choices visible in Entry's own history, not a new visual theme.

| Change | Intent |
| --- | --- |
| #112 (86029aeb, 66a4e4ed), #125 (b097e48b) | Fix mobile overflow, compact model controls and plain icons; explicitly return to the earlier layout rather than add a separate skill button. |
| #236 (a0c94ba5), #254 (605ef7c8), #255 (56e41e1c), #275 (52e87da1) | Sable token pills and shell/draft behaviors, 20px frosted surface, mobile context popover, compact permission control. |
| #466 (6f23e08e), #468 (482e6c7c), #470 (5d254633), #473 (96335598) | Compact permission selection, plain permission icon, half-sheet model picker and direct effort selection, model/context/usage views. |
| #486 (b90e680c), #490 (ecda9089), #494 (7d1dd1b8), #506 (72c74173), #509 (e98298cc) | Reliable Stop, simpler context and links, archived-gate presentation, branch top-right and permission in the right action cluster, no duplicate drawer handle. |
| #513 (53e05fa3), #516 (d5c1bfeb), #571 (8e0a01ea) | Plan mode and Shift+Tab, inline approval and credential forms; preserve functional states. |
| #600 (9ef6ca50), #604 (1b5015ca), #613 (57c460a6) | Reliability, durable submission and streaming; retain inert legible drafts, explicit accessible names, direct truthful context usage. #613's stacked toolbar and blanket 44px sizing are not the original design. |

The historical baseline is the code directly before #613 (48c19dbf), not a speculative mockup.
