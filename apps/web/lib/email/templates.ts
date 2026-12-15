const APP_URL =
  process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ||
  "https://entry-agents.dev";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

interface DetailRow {
  label: string;
  value: string;
  mono?: boolean;
}

type EmailTone = "neutral" | "success" | "warning" | "danger";

function renderDetailTable(rows: DetailRow[]): string {
  const renderedRows = rows
    .map((row, idx) => {
      const borderTop = idx === 0 ? "" : "border-top:1px solid #f1f5f9;";
      const valueFont = row.mono
        ? "font-family:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,monospace;font-size:13px;"
        : "font-size:13.5px;";
      return `<tr>
        <td style="padding:10px 0;${borderTop}font-size:13px;color:#64748b;width:36%;">
          ${escapeHtml(row.label)}
        </td>
        <td align="right" style="padding:10px 0;${borderTop}${valueFont}font-weight:500;color:#0f172a;font-variant-numeric:tabular-nums;">
          ${escapeHtml(row.value)}
        </td>
      </tr>`;
    })
    .join("");

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 0;border-top:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;border-collapse:collapse;">
    ${renderedRows}
  </table>`;
}

function renderLayout(params: {
  previewText: string;
  heading: string;
  subheading?: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
  tone?: EmailTone;
  showPreferencesLink?: boolean;
}): string {
  const ctaBg = params.tone === "danger" ? "#b91c1c" : "#0f172a";
  const ctaBlock =
    params.ctaLabel && params.ctaUrl
      ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:24px;">
          <tr>
            <td>
              <a href="${escapeHtml(params.ctaUrl)}" style="display:inline-block;background:${ctaBg};color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:11px 22px;border-radius:999px;letter-spacing:-0.01em;">
                ${escapeHtml(params.ctaLabel)}
              </a>
            </td>
          </tr>
        </table>`
      : "";

  const footerLinks = params.showPreferencesLink
    ? `<a href="${APP_URL}/settings/preferences#notifications" style="color:#64748b;text-decoration:none;">Notifications</a> &middot; <a href="${APP_URL}/terms" style="color:#64748b;text-decoration:none;">Terms of Service</a>`
    : `<a href="${APP_URL}/terms" style="color:#64748b;text-decoration:none;">Terms of Service</a>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="color-scheme" content="light" />
  <title>${escapeHtml(params.heading)}</title>
</head>
<body style="margin:0;padding:0;background:#ffffff;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,Helvetica,Arial,sans-serif;color:#0f172a;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    ${escapeHtml(params.previewText)}
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;">
    <tr>
      <td align="center" style="padding:36px 24px 40px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;text-align:left;">
          <!-- Logo -->
          <tr>
            <td style="padding-bottom:28px;">
              <a href="${APP_URL}" style="display:inline-block;text-decoration:none;">
                <img src="${APP_URL}/logo-light.png?v=3" alt="Entry" width="38" height="38" style="display:block;border-radius:8px;border:0;outline:none;" />
              </a>
            </td>
          </tr>

          <!-- Content -->
          <tr>
            <td>
              <h1 style="margin:0;font-size:22px;line-height:1.3;font-weight:600;color:#0f172a;letter-spacing:-0.02em;">
                ${escapeHtml(params.heading)}
              </h1>
              ${
                params.subheading
                  ? `<p style="margin:6px 0 0;font-size:14.5px;line-height:1.5;color:#64748b;">
                      ${escapeHtml(params.subheading)}
                    </p>`
                  : ""
              }
              <div style="margin-top:14px;font-size:14.5px;line-height:1.6;color:#334155;">
                ${params.bodyHtml}
              </div>
              ${ctaBlock}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding-top:36px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #e2e8f0;padding-top:16px;">
                <tr>
                  <td style="padding-top:16px;font-size:12px;line-height:1.5;color:#94a3b8;">
                    &copy; ${new Date().getFullYear()} Entry
                  </td>
                  <td align="right" style="padding-top:16px;font-size:12px;line-height:1.5;color:#94a3b8;white-space:nowrap;">
                    ${footerLinks}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderWelcomeEmail(params: {
  name?: string | null;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/chats`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your Entry workspace is ready with $0.50 in starter credit.</p>
  `;

  return {
    subject: "Welcome to Entry",
    html: renderLayout({
      previewText:
        "Your Entry workspace is ready with $0.50 in starter credit.",
      heading: "Welcome to Entry",
      bodyHtml,
      ctaLabel: "Open Entry",
      ctaUrl,
    }),
    text: `${greeting}\n\nYour Entry workspace is ready with $0.50 in starter credit.\n\nOpen Entry: ${ctaUrl}\n`,
  };
}

export function renderSubscriptionConfirmedEmail(params: {
  name?: string | null;
  planName: string;
  creditGrantUsd: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/chats`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your <strong>Entry ${escapeHtml(params.planName)}</strong> plan is active with <strong>${escapeHtml(params.creditGrantUsd)}</strong> in monthly credits.</p>
  `;

  return {
    subject: `Entry ${params.planName} is active`,
    html: renderLayout({
      previewText: `Your Entry ${params.planName} plan is active with ${params.creditGrantUsd} in monthly credits.`,
      heading: `Entry ${params.planName} is active`,
      bodyHtml,
      ctaLabel: "Open Entry",
      ctaUrl,
    }),
    text: `${greeting}\n\nYour Entry ${params.planName} plan is active with ${params.creditGrantUsd} in monthly credits.\n\nOpen Entry: ${ctaUrl}\n`,
  };
}

export function renderSubscriptionCancelledEmail(params: {
  name?: string | null;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/pricing`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your paid subscription has ended and your account is now on the Free plan. Your chats remain saved.</p>
  `;

  return {
    subject: "Your Entry subscription has ended",
    html: renderLayout({
      previewText:
        "Your account is now on the Free plan. Your chats remain saved.",
      heading: "Subscription ended",
      bodyHtml,
      ctaLabel: "View plans",
      ctaUrl,
    }),
    text: `${greeting}\n\nYour paid subscription has ended and your account is now on the Free plan. Your chats remain saved.\n\nView plans: ${ctaUrl}\n`,
  };
}

export function renderCreditTopupReceiptEmail(params: {
  name?: string | null;
  amountUsd: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/settings/billing`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} we received your payment and added <strong>${escapeHtml(params.amountUsd)}</strong> to your Entry balance.</p>
  `;

  return {
    subject: `Receipt: ${params.amountUsd} added to Entry`,
    html: renderLayout({
      previewText: `${params.amountUsd} added to your Entry balance.`,
      heading: `${params.amountUsd} credit added`,
      bodyHtml,
      ctaLabel: "View billing",
      ctaUrl,
    }),
    text: `${greeting}\n\nWe received your payment and added ${params.amountUsd} to your Entry balance.\n\nView billing: ${ctaUrl}\n`,
  };
}

export function renderBackgroundTaskCompletedEmail(params: {
  name?: string | null;
  chatId: string;
  chatTitle: string;
  durationLabel: string;
  stepsCount: number;
  costUsd?: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`;

  const detailRows: DetailRow[] = [
    { label: "Duration", value: params.durationLabel, mono: true },
    { label: "Steps", value: `${params.stepsCount}`, mono: true },
  ];
  if (params.costUsd) {
    detailRows.push({ label: "Cost", value: params.costUsd, mono: true });
  }

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your task finished while you were away.</p>
    ${renderDetailTable(detailRows)}
  `;

  const costText = params.costUsd ? `\nCost: ${params.costUsd}` : "";

  return {
    subject: `Task finished: ${params.chatTitle}`,
    html: renderLayout({
      previewText: `${params.chatTitle} finished in ${params.durationLabel}.`,
      heading: "Task finished",
      subheading: params.chatTitle,
      bodyHtml,
      ctaLabel: "Review results",
      ctaUrl,
      showPreferencesLink: true,
    }),
    text: `${greeting}\n\nYour task "${params.chatTitle}" finished while you were away.\n\nDuration: ${params.durationLabel}\nSteps: ${params.stepsCount}${costText}\n\nReview results: ${ctaUrl}\n`,
  };
}

export function renderCreditsDepletedEmail(params: {
  name?: string | null;
  planName?: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/settings/billing`;
  const isTopPlan = (params.planName ?? "").trim().toLowerCase() === "builder";
  const actionLine = isTopPlan
    ? "Your runs are paused until you add credits."
    : "Your runs are paused. Add credits or upgrade to continue.";

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} ${escapeHtml(actionLine)}</p>
  `;

  return {
    subject: "You've used 100% of your Entry credits",
    html: renderLayout({
      previewText: "You've used 100% of your Entry credits.",
      heading: "You've used 100% of your credits",
      bodyHtml,
      ctaLabel: "Add credits",
      ctaUrl,
      tone: "danger",
      showPreferencesLink: true,
    }),
    text: `${greeting}\n\nYou've used 100% of your Entry credits. ${actionLine}\n\nAdd credits: ${ctaUrl}\n`,
  };
}

export function renderNewLocationLoginEmail(params: {
  name?: string | null;
  location: string;
  ipAddress: string;
  deviceLabel: string;
  loginTime: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/settings/accounts#sessions`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} a new sign-in occurred on your account. If this wasn't you, revoke it from your active sessions.</p>
    ${renderDetailTable([
      { label: "Location", value: params.location },
      { label: "IP", value: params.ipAddress, mono: true },
      { label: "Device", value: params.deviceLabel },
      { label: "Time", value: params.loginTime, mono: true },
    ])}
  `;

  return {
    subject: `New sign-in from ${params.location}`,
    html: renderLayout({
      previewText: `New sign-in from ${params.location} (${params.ipAddress}).`,
      heading: "New sign-in detected",
      bodyHtml,
      ctaLabel: "Review sessions",
      ctaUrl,
      tone: "warning",
      showPreferencesLink: true,
    }),
    text: `${greeting}\n\nNew sign-in to Entry.\n\nLocation: ${params.location}\nIP: ${params.ipAddress}\nDevice: ${params.deviceLabel}\nTime: ${params.loginTime}\n\nReview sessions: ${ctaUrl}\n`,
  };
}

export function renderChatFailedEmail(params: {
  name?: string | null;
  chatId: string;
  chatTitle: string;
  errorSummary: string;
  stepsCompleted?: number;
  durationLabel?: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`;
  const cleanError = params.errorSummary.trim().slice(0, 280);

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your run stopped early.</p>
    <div style="margin:16px 0 0;padding:12px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;font-family:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,monospace;font-size:12.5px;line-height:1.5;color:#991b1b;word-break:break-word;">
      ${escapeHtml(cleanError)}
    </div>
  `;

  return {
    subject: `Run stopped: ${params.chatTitle}`,
    html: renderLayout({
      previewText: `Run stopped in "${params.chatTitle}": ${cleanError.slice(0, 90)}`,
      heading: "Run stopped early",
      subheading: params.chatTitle,
      bodyHtml,
      ctaLabel: "Open chat",
      ctaUrl,
      tone: "danger",
      showPreferencesLink: true,
    }),
    text: `${greeting}\n\nYour run in "${params.chatTitle}" stopped early.\n\nError: ${cleanError}\n\nOpen chat: ${ctaUrl}\n`,
  };
}

export function renderAutomationCompletedEmail(params: {
  name?: string | null;
  automationName: string;
  chatId: string;
  summary: string;
  durationLabel?: string;
  costUsd?: number;
}): RenderedEmail {
  const greeting = params.name ? `Hi ${params.name},` : "Hi,";
  const ctaUrl = `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`;
  const cleanSummary = params.summary.trim().slice(0, 600);
  const metaParts: string[] = [];
  if (params.durationLabel) metaParts.push(`Duration: ${params.durationLabel}`);
  if (typeof params.costUsd === "number" && params.costUsd > 0) {
    metaParts.push(`Cost: $${params.costUsd.toFixed(3)}`);
  }

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your scheduled automation <strong>${escapeHtml(params.automationName)}</strong> finished.</p>
    ${metaParts.length > 0 ? `<p style="margin:10px 0 0;font-size:12.5px;color:#6b7280;">${escapeHtml(metaParts.join(" · "))}</p>` : ""}
    ${cleanSummary ? `<div style="margin:16px 0 0;padding:12px 14px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;font-size:13.5px;line-height:1.55;color:#111827;white-space:pre-wrap;">${escapeHtml(cleanSummary)}</div>` : ""}
  `;

  return {
    subject: `Automation completed: ${params.automationName}`,
    html: renderLayout({
      previewText: `${params.automationName} finished: ${cleanSummary.slice(0, 90)}`,
      heading: "Automation completed",
      subheading: params.automationName,
      bodyHtml,
      ctaLabel: "Open run in Entry",
      ctaUrl,
      tone: "default",
      showPreferencesLink: true,
    }),
    text: `${greeting}\n\nYour automation "${params.automationName}" finished.${metaParts.length > 0 ? "\n" + metaParts.join(" · ") : ""}\n\n${cleanSummary}\n\nOpen run: ${ctaUrl}\n`,
  };
}

export function renderAutomationFailedEmail(params: {
  name?: string | null;
  automationName: string;
  chatId?: string | null;
  errorSummary: string;
  autoPaused: boolean;
}): RenderedEmail {
  const greeting = params.name ? `Hi ${params.name},` : "Hi,";
  const ctaUrl = params.chatId
    ? `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`
    : `${APP_URL}/automations`;
  const cleanError = params.errorSummary.trim().slice(0, 320);

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your automation <strong>${escapeHtml(params.automationName)}</strong> failed.${params.autoPaused ? " It has been automatically paused after 3 consecutive failures." : ""}</p>
    <div style="margin:16px 0 0;padding:12px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;font-family:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,monospace;font-size:12.5px;line-height:1.5;color:#991b1b;word-break:break-word;">
      ${escapeHtml(cleanError)}
    </div>
  `;

  return {
    subject: params.autoPaused
      ? `Automation auto-paused: ${params.automationName}`
      : `Automation failed: ${params.automationName}`,
    html: renderLayout({
      previewText: `${params.automationName} failed: ${cleanError.slice(0, 90)}`,
      heading: params.autoPaused
        ? "Automation auto-paused"
        : "Automation failed",
      subheading: params.automationName,
      bodyHtml,
      ctaLabel: params.chatId ? "Inspect run in Entry" : "Open Automations",
      ctaUrl,
      tone: "danger",
      showPreferencesLink: true,
    }),
    text: `${greeting}\n\nYour automation "${params.automationName}" failed.${params.autoPaused ? " It was auto-paused after 3 consecutive failures." : ""}\n\nError: ${cleanError}\n\nView: ${ctaUrl}\n`,
  };
}

export function renderPrReviewCompletedEmail(params: {
  name?: string | null;
  repoFullName: string;
  prNumber: number;
  prTitle?: string | null;
  verdict: string;
  findingsCount: number;
  summary: string;
  chatId: string;
  prReviewRunId: string;
}): RenderedEmail {
  const greeting = params.name ? `Hi ${params.name},` : "Hi,";
  const fixUrl = `${APP_URL}/chats/${encodeURIComponent(params.chatId)}?fixPrReviewRunId=${encodeURIComponent(params.prReviewRunId)}`;
  const cleanSummary = params.summary.trim().slice(0, 500);
  const verdictLabel =
    params.verdict === "approve"
      ? "Approved"
      : params.verdict === "request_changes"
        ? "Changes requested"
        : "Reviewed";

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} Entry finished reviewing <strong>${escapeHtml(params.repoFullName)} #${params.prNumber}</strong>${params.prTitle ? ` (${escapeHtml(params.prTitle)})` : ""}.</p>
    <p style="margin:10px 0 0;font-size:13px;color:#374151;">Verdict: <strong>${escapeHtml(verdictLabel)}</strong> · ${params.findingsCount} finding${params.findingsCount === 1 ? "" : "s"}</p>
    ${cleanSummary ? `<div style="margin:14px 0 0;padding:12px 14px;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;font-size:13.5px;line-height:1.55;color:#111827;white-space:pre-wrap;">${escapeHtml(cleanSummary)}</div>` : ""}
  `;

  return {
    subject: `PR #${params.prNumber} ${verdictLabel.toLowerCase()} (${params.repoFullName})`,
    html: renderLayout({
      previewText: `${verdictLabel} on ${params.repoFullName} #${params.prNumber} (${params.findingsCount} findings)`,
      heading: `PR #${params.prNumber} review complete`,
      subheading: params.repoFullName,
      bodyHtml,
      ctaLabel:
        params.findingsCount > 0 ? "Fix in Entry" : "View review in Entry",
      ctaUrl:
        params.findingsCount > 0
          ? fixUrl
          : `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`,
      tone: params.verdict === "request_changes" ? "warning" : "default",
      showPreferencesLink: true,
    }),
    text: `${greeting}\n\nEntry finished reviewing ${params.repoFullName} #${params.prNumber}.\nVerdict: ${verdictLabel} (${params.findingsCount} findings)\n\n${cleanSummary}\n\nOpen in Entry: ${params.findingsCount > 0 ? fixUrl : `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`}\n`,
  };
}
