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

const TONE_STYLES: Record<
  EmailTone,
  { bar: string; dot: string; pillBg: string; pillText: string }
> = {
  neutral: {
    bar: "#171717",
    dot: "#171717",
    pillBg: "#f5f5f4",
    pillText: "#44403c",
  },
  success: {
    bar: "#059669",
    dot: "#10b981",
    pillBg: "#ecfdf5",
    pillText: "#047857",
  },
  warning: {
    bar: "#d97706",
    dot: "#f59e0b",
    pillBg: "#fffbeb",
    pillText: "#b45309",
  },
  danger: {
    bar: "#dc2626",
    dot: "#ef4444",
    pillBg: "#fef2f2",
    pillText: "#b91c1c",
  },
};

function renderDetailTable(rows: DetailRow[]): string {
  const renderedRows = rows
    .map((row, idx) => {
      const borderTop = idx === 0 ? "" : "border-top:1px solid #ecebe8;";
      const valueFont = row.mono
        ? "font-family:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,monospace;font-size:13px;"
        : "font-size:13.5px;";
      return `<tr>
        <td style="padding:12px 0;${borderTop}font-size:13px;color:#78716c;width:40%;">
          ${escapeHtml(row.label)}
        </td>
        <td align="right" style="padding:12px 0;${borderTop}${valueFont}font-weight:500;color:#1c1917;font-variant-numeric:tabular-nums;">
          ${escapeHtml(row.value)}
        </td>
      </tr>`;
    })
    .join("");

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 0;border-top:1px solid #e7e5e4;border-bottom:1px solid #e7e5e4;border-collapse:collapse;">
    ${renderedRows}
  </table>`;
}

function renderStepList(
  items: Array<{ title: string; detail: string }>,
): string {
  const rows = items
    .map((item, idx) => {
      const paddingTop = idx === 0 ? "0" : "14px";
      return `<tr>
        <td valign="top" style="padding-top:${paddingTop};padding-right:14px;width:24px;">
          <div style="width:22px;height:22px;line-height:22px;text-align:center;border-radius:999px;background:#f5f5f4;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:600;color:#44403c;">
            ${idx + 1}
          </div>
        </td>
        <td valign="top" style="padding-top:${paddingTop};">
          <div style="font-size:14px;font-weight:600;color:#1c1917;line-height:1.4;">
            ${escapeHtml(item.title)}
          </div>
          <div style="margin-top:3px;font-size:13.5px;color:#57534e;line-height:1.55;">
            ${escapeHtml(item.detail)}
          </div>
        </td>
      </tr>`;
    })
    .join("");

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0 0;">
    ${rows}
  </table>`;
}

function renderLayout(params: {
  previewText: string;
  category: string;
  heading: string;
  subheading?: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string;
  secondaryLinkLabel?: string;
  secondaryLinkUrl?: string;
  footerNote?: string;
  tone?: EmailTone;
}): string {
  const tone = TONE_STYLES[params.tone ?? "neutral"];
  const ctaBg = params.tone === "danger" ? "#b91c1c" : "#111111";
  const ctaBlock =
    params.ctaLabel && params.ctaUrl
      ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:28px;">
          <tr>
            <td>
              <a href="${escapeHtml(params.ctaUrl)}" style="display:inline-block;background:${ctaBg};color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 24px;border-radius:8px;letter-spacing:-0.01em;">
                ${escapeHtml(params.ctaLabel)}
              </a>
            </td>
            ${
              params.secondaryLinkLabel && params.secondaryLinkUrl
                ? `<td style="padding-left:18px;">
                    <a href="${escapeHtml(params.secondaryLinkUrl)}" style="font-size:13.5px;font-weight:500;color:#57534e;text-decoration:none;">
                      ${escapeHtml(params.secondaryLinkLabel)} &rarr;
                    </a>
                  </td>`
                : ""
            }
          </tr>
        </table>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="color-scheme" content="light" />
  <title>${escapeHtml(params.heading)}</title>
</head>
<body style="margin:0;padding:0;background:#fafaf9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,Helvetica,Arial,sans-serif;color:#1c1917;-webkit-font-smoothing:antialiased;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">
    ${escapeHtml(params.previewText)}
  </div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafaf9;padding:36px 16px 48px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#ffffff;border:1px solid #e7e5e4;border-radius:12px;overflow:hidden;">
          <!-- Top semantic accent bar -->
          <tr>
            <td style="height:3px;background:${tone.bar};font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- Entry Cloud Sky Header -->
          <tr>
            <td background="${APP_URL}/images/hero-cloud-light.jpg" style="background-color:#eef2f7;background-image:url('${APP_URL}/images/hero-cloud-light.jpg');background-size:cover;background-position:center;padding:28px 32px;border-bottom:1px solid #e5e7eb;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <table role="presentation" cellpadding="0" cellspacing="0">
                      <tr>
                        <td style="vertical-align:middle;">
                          <img src="${APP_URL}/logo-light.png?v=3" alt="Entry" width="28" height="28" style="display:block;border-radius:7px;border:0;outline:none;" />
                        </td>
                        <td style="padding-left:10px;vertical-align:middle;font-size:16px;font-weight:600;color:#0f172a;letter-spacing:-0.025em;">
                          Entry
                        </td>
                      </tr>
                    </table>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background:rgba(255,255,255,0.88);border:1px solid rgba(15,23,42,0.08);font-size:11.5px;font-weight:500;color:${tone.pillText};">
                      ${escapeHtml(params.category)}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main body -->
          <tr>
            <td style="padding:32px;">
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
              <div style="margin-top:18px;font-size:14px;line-height:1.6;color:#334155;">
                ${params.bodyHtml}
              </div>
              ${ctaBlock}
            </td>
          </tr>

          <!-- Quiet footer -->
          <tr>
            <td style="padding:16px 32px;background:#f8fafc;border-top:1px solid #e5e7eb;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="font-size:12px;line-height:1.6;color:#64748b;">
                    ${escapeHtml(params.footerNote ?? "Entry · Cloud workspace for AI coding agents")}
                  </td>
                  <td align="right" style="font-size:12px;line-height:1.6;color:#64748b;white-space:nowrap;">
                    <a href="${APP_URL}/chats" style="color:#475569;text-decoration:none;">Chats</a>
                    &nbsp;&middot;&nbsp;
                    <a href="${APP_URL}/settings/billing" style="color:#475569;text-decoration:none;">Billing</a>
                    &nbsp;&middot;&nbsp;
                    <a href="mailto:support@entry-agents.dev" style="color:#475569;text-decoration:none;">Support</a>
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
  const greeting = firstName ? `Hi ${firstName},` : "Welcome,";
  const ctaUrl = `${APP_URL}/chats`;

  const bodyHtml = `
    <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
    <p style="margin:0;">Your Entry workspace is ready. We added <strong>$1.00 in starter credit</strong> so you can run real tasks immediately—whether you are writing code in an isolated Linux sandbox or working across your connected apps.</p>
    ${renderStepList([
      {
        title: "Start a chat from any device",
        detail:
          "Describe a task or attach a GitHub repo. Entry plans, edits, runs tests, and verifies its own work.",
      },
      {
        title: "Close the tab and stay offline",
        detail:
          "Long tasks run on durable server workflows in the cloud, so they keep making progress even when your phone is locked.",
      },
      {
        title: "Connect your daily tools",
        detail:
          "Link GitHub, Gmail, Google Tasks, Slack, or Notion when you need Entry to act outside the repo.",
      },
    ])}
    ${renderDetailTable([
      { label: "Starter credit", value: "$1.00", mono: true },
      { label: "Workspace URL", value: "entry-agents.dev/chats", mono: true },
    ])}
  `;

  return {
    subject: "Welcome to Entry",
    html: renderLayout({
      previewText:
        "Your workspace is ready with $1.00 in starter credit. Start a task from any device.",
      category: "Account",
      heading: "Your workspace is ready",
      subheading:
        "Code, research, and run your tools in the cloud—even offline.",
      bodyHtml,
      ctaLabel: "Open workspace",
      ctaUrl,
      secondaryLinkLabel: "Connect apps",
      secondaryLinkUrl: `${APP_URL}/settings/connections`,
    }),
    text: `${greeting}\n\nYour Entry workspace is ready with $1.00 in starter credit.\n\n1. Start a chat from any device or attach a GitHub repo.\n2. Close the tab — long tasks keep running in the cloud while you're offline.\n3. Connect GitHub, Gmail, Tasks, Slack, or Notion from Settings.\n\nOpen workspace: ${ctaUrl}\n`,
  };
}

export function renderSubscriptionConfirmedEmail(params: {
  name?: string | null;
  planName: string;
  creditGrantUsd: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hello,";
  const ctaUrl = `${APP_URL}/chats`;

  const bodyHtml = `
    <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
    <p style="margin:0;">Your <strong>Entry ${escapeHtml(params.planName)}</strong> plan is now active. Your monthly usage credits have been added to your balance and are ready across all models.</p>
    ${renderDetailTable([
      { label: "Plan", value: `Entry ${params.planName}` },
      { label: "Usage credit added", value: params.creditGrantUsd, mono: true },
      { label: "Status", value: "Active" },
    ])}
  `;

  return {
    subject: `Your Entry ${params.planName} plan is active`,
    html: renderLayout({
      previewText: `Entry ${params.planName} is active with ${params.creditGrantUsd} in usage credits.`,
      category: "Billing",
      heading: `Entry ${params.planName} is active`,
      subheading: "Your credits are available immediately across all models.",
      bodyHtml,
      ctaLabel: "Open workspace",
      ctaUrl,
      secondaryLinkLabel: "Manage billing",
      secondaryLinkUrl: `${APP_URL}/settings/billing`,
    }),
    text: `${greeting}\n\nYour Entry ${params.planName} plan is now active and ${params.creditGrantUsd} in usage credits has been added to your balance.\n\nOpen workspace: ${ctaUrl}\nManage billing: ${APP_URL}/settings/billing\n`,
  };
}

export function renderSubscriptionCancelledEmail(params: {
  name?: string | null;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hello,";
  const ctaUrl = `${APP_URL}/pricing`;

  const bodyHtml = `
    <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
    <p style="margin:0;">Your paid Entry subscription has ended and your account has been moved back to the Free plan. All of your existing chats, history, and connected settings remain intact.</p>
    ${renderDetailTable([
      { label: "Current plan", value: "Free" },
      { label: "Chat history", value: "Preserved" },
    ])}
  `;

  return {
    subject: "Your Entry subscription has ended",
    html: renderLayout({
      previewText:
        "Your account has moved to the Free plan. Your chat history remains intact.",
      category: "Billing",
      heading: "Subscription ended",
      subheading: "Your account is now on the Free plan.",
      bodyHtml,
      ctaLabel: "View plans",
      ctaUrl,
      secondaryLinkLabel: "Open workspace",
      secondaryLinkUrl: `${APP_URL}/chats`,
    }),
    text: `${greeting}\n\nYour paid Entry subscription has ended and your account has moved back to the Free plan. Your chats and history remain preserved.\n\nView plans: ${ctaUrl}\n`,
  };
}

export function renderCreditTopupReceiptEmail(params: {
  name?: string | null;
  amountUsd: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hello,";
  const ctaUrl = `${APP_URL}/settings/billing`;

  const bodyHtml = `
    <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
    <p style="margin:0;">We received your payment and credited your Entry wallet. Your balance is available immediately for all models and background runs.</p>
    ${renderDetailTable([
      { label: "Credit added", value: params.amountUsd, mono: true },
      { label: "Availability", value: "Immediate" },
    ])}
  `;

  return {
    subject: `Receipt: ${params.amountUsd} Entry credit top-up`,
    html: renderLayout({
      previewText: `${params.amountUsd} in usage credits added to your Entry wallet.`,
      category: "Receipt",
      heading: "Credit top-up confirmed",
      subheading: `${params.amountUsd} has been added to your Entry balance.`,
      bodyHtml,
      ctaLabel: "View billing",
      ctaUrl,
      secondaryLinkLabel: "Open workspace",
      secondaryLinkUrl: `${APP_URL}/chats`,
    }),
    text: `${greeting}\n\nWe received your payment and added ${params.amountUsd} in usage credits to your Entry wallet.\n\nView billing: ${ctaUrl}\n`,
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
  const greeting = firstName ? `Hi ${firstName},` : "Hello,";
  const ctaUrl = `${APP_URL}/chats/${encodeURIComponent(params.chatId)}`;

  const detailRows: DetailRow[] = [
    { label: "Chat", value: params.chatTitle },
    { label: "Elapsed time", value: params.durationLabel, mono: true },
    { label: "Autonomous steps", value: `${params.stepsCount}`, mono: true },
  ];
  if (params.costUsd) {
    detailRows.push({ label: "Total cost", value: params.costUsd, mono: true });
  }

  const bodyHtml = `
    <p style="margin:0 0 12px;">${escapeHtml(greeting)}</p>
    <p style="margin:0;">Your background run completed while you were away. Open the chat to review the final summary, inspect changed files, or send a follow-up.</p>
    ${renderDetailTable(detailRows)}
  `;

  const costText = params.costUsd ? `\nTotal cost: ${params.costUsd}` : "";

  return {
    subject: `Task finished: ${params.chatTitle}`,
    html: renderLayout({
      previewText: `${params.chatTitle} finished in ${params.durationLabel} across ${params.stepsCount} steps.`,
      category: "Background run",
      heading: "Your background task finished",
      subheading: params.chatTitle,
      bodyHtml,
      ctaLabel: "Review results",
      ctaUrl,
    }),
    text: `${greeting}\n\nYour background task "${params.chatTitle}" finished while you were away.\n\nElapsed time: ${params.durationLabel}\nAutonomous steps: ${params.stepsCount}${costText}\n\nReview results: ${ctaUrl}\n`,
  };
}

export function renderLowCreditBalanceEmail(params: {
  name?: string | null;
  remainingUsd: string;
  planName: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hello,";
  const ctaUrl = `${APP_URL}/settings/billing`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your credit balance is running low. Add credits or upgrade to keep runs uninterrupted.</p>
    ${renderDetailTable([
      { label: "Remaining", value: params.remainingUsd, mono: true },
      { label: "Plan", value: params.planName },
    ])}
  `;

  return {
    subject: `Low credits: ${params.remainingUsd} left`,
    html: renderLayout({
      previewText: `${params.remainingUsd} remaining on your Entry ${params.planName} plan.`,
      category: "Billing",
      heading: "Credit balance is low",
      subheading: `${params.remainingUsd} remaining`,
      bodyHtml,
      ctaLabel: "Add credits",
      ctaUrl,
      tone: "warning",
    }),
    text: `${greeting}\n\nYour Entry credit balance is low (${params.remainingUsd} left on ${params.planName}).\n\nAdd credits: ${ctaUrl}\n`,
  };
}

export function renderCreditsDepletedEmail(params: {
  name?: string | null;
  planName: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";
  const ctaUrl = `${APP_URL}/settings/billing`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your balance hit $0.00. New runs are paused until you top up or upgrade.</p>
    ${renderDetailTable([
      { label: "Balance", value: "$0.00", mono: true },
      { label: "Plan", value: params.planName },
    ])}
  `;

  return {
    subject: "Entry credits depleted",
    html: renderLayout({
      previewText: "Your Entry credit balance reached $0.00.",
      category: "Billing",
      heading: "Credits depleted",
      subheading: "Add credits to resume runs",
      bodyHtml,
      ctaLabel: "Open billing",
      ctaUrl,
      tone: "danger",
    }),
    text: `${greeting}\n\nYour Entry balance reached $0.00 on ${params.planName}. Add credits to resume runs: ${ctaUrl}\n`,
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
  const ctaUrl = `${APP_URL}/settings`;

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} a new sign-in occurred on your Entry account. If this wasn't you, revoke active sessions in settings.</p>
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
      category: "Security",
      heading: "New sign-in detected",
      subheading: params.location,
      bodyHtml,
      ctaLabel: "Review sessions",
      ctaUrl,
      tone: "warning",
    }),
    text: `${greeting}\n\nNew sign-in to Entry.\n\nLocation: ${params.location}\nIP: ${params.ipAddress}\nDevice: ${params.deviceLabel}\nTime: ${params.loginTime}\n\nReview sessions: ${ctaUrl}\n`,
  };
}

export function renderPullRequestOpenedEmail(params: {
  name?: string | null;
  repoFullName: string;
  prTitle: string;
  prNumber: number;
  prUrl: string;
  branchName: string;
}): RenderedEmail {
  const firstName = params.name?.trim().split(/\s+/)[0];
  const greeting = firstName ? `Hi ${firstName},` : "Hi,";

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your agent opened a pull request ready for review.</p>
    ${renderDetailTable([
      { label: "Repo", value: params.repoFullName, mono: true },
      { label: "PR", value: `#${params.prNumber} ${params.prTitle}` },
      { label: "Branch", value: params.branchName, mono: true },
    ])}
  `;

  return {
    subject: `PR #${params.prNumber} opened on ${params.repoFullName}`,
    html: renderLayout({
      previewText: `PR #${params.prNumber}: ${params.prTitle}`,
      category: "GitHub",
      heading: `PR #${params.prNumber} is ready`,
      subheading: params.prTitle,
      bodyHtml,
      ctaLabel: "View on GitHub",
      ctaUrl: params.prUrl,
      tone: "success",
    }),
    text: `${greeting}\n\nPR #${params.prNumber} opened on ${params.repoFullName}: ${params.prTitle}\nBranch: ${params.branchName}\n${params.prUrl}\n`,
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

  const detailRows: DetailRow[] = [{ label: "Chat", value: params.chatTitle }];
  if (typeof params.stepsCompleted === "number") {
    detailRows.push({
      label: "Steps",
      value: `${params.stepsCompleted}`,
      mono: true,
    });
  }
  if (params.durationLabel) {
    detailRows.push({
      label: "Duration",
      value: params.durationLabel,
      mono: true,
    });
  }

  const bodyHtml = `
    <p style="margin:0;">${escapeHtml(greeting)} your run stopped early. Your workspace files are saved — open the chat to retry.</p>
    <div style="margin:18px 0 0;padding:12px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;font-family:ui-monospace,SFMono-Regular,'SF Mono',Menlo,Consolas,monospace;font-size:12.5px;line-height:1.5;color:#991b1b;word-break:break-word;">
      ${escapeHtml(cleanError)}
    </div>
    ${renderDetailTable(detailRows)}
  `;

  return {
    subject: `Run failed: ${params.chatTitle}`,
    html: renderLayout({
      previewText: `Run failed in "${params.chatTitle}": ${cleanError.slice(0, 90)}`,
      category: "Run failed",
      heading: "Run stopped early",
      subheading: params.chatTitle,
      bodyHtml,
      ctaLabel: "Open chat",
      ctaUrl,
      tone: "danger",
    }),
    text: `${greeting}\n\nYour run in "${params.chatTitle}" stopped early.\n\nError: ${cleanError}\n\nOpen chat: ${ctaUrl}\n`,
  };
}
