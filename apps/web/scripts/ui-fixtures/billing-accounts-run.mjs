// Opt-in local settings route contract. Uses the existing CDP driver.
import assert from "node:assert/strict";
import {
  assertSettingsHeading,
  assertSettingsNavigationLabel,
} from "./settings-heading-contract.mjs";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { launchChrome, createPage } from "./chromium.mjs";
const baseline = process.argv.includes("--baseline");
const upgradeOnly = process.argv.includes("--upgrade-only");
const billingOnly = process.argv.includes("--billing-only");
const input = process.argv.find((item) => item.startsWith("--input="));
const output = process.argv.find((item) => item.startsWith("--output="));
const artifact = output ? resolve(output.slice(9)) : null;
if (artifact) await mkdir(artifact, { recursive: true });
const tmp = await mkdtemp(join(tmpdir(), "entry-settings-fixture-"));
const work = input ? resolve(input.slice(8)) : tmp;
const webRoot = resolve(import.meta.dirname, "../..");
let browser, server;
const report = [];
const viewports = [
  { width: 320, height: 720, mobile: true },
  { width: 375, height: 812, mobile: true },
  { width: 1440, height: 900, mobile: false },
];
const routes = ["billing", "accounts", "pricing", "upgrade", "callback"];
const mime = {
  "index.html": "text/html",
  "global.css": "text/css",
  "billing-accounts-fixture.js": "text/javascript",
};
try {
  if (!input) {
    const build = spawnSync(
      process.env.BUN || "bun",
      [join(import.meta.dirname, "billing-accounts-build.mjs"), work],
      { cwd: webRoot, stdio: "inherit" },
    );
    if (build.status !== 0) throw new Error("Settings fixture build failed");
  }
  server = createServer(async (req, res) => {
    const path =
      new URL(req.url, "http://localhost").pathname.slice(1) || "index.html";
    if (!Object.hasOwn(mime, path) || req.method !== "GET") {
      res.writeHead(404).end();
      return;
    }
    try {
      res.writeHead(200, {
        "Content-Type": mime[path],
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'",
      });
      res.end(await readFile(join(work, path)));
    } catch {
      res.end();
    }
  });
  await new Promise((resolve, reject) =>
    server.listen(0, "127.0.0.1", resolve).on("error", reject),
  );
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await launchChrome(join(tmp, "profile"));
  const defaultScenarios = [
    ...viewports.flatMap((v) =>
      routes.map((screen) => ({
        v,
        screen,
        state: screen === "callback" ? "callback-pending" : "active",
        currency: v.mobile ? "NGN" : "USD",
      })),
    ),
    ...[
      "zero",
      "free",
      "loading",
      "error",
      "stale",
      "topup-link",
      "topup-invalid",
      "topup-free",
    ].map((state) => ({
      v: viewports[0],
      screen: "billing",
      state,
      currency: "NGN",
    })),
    ...["empty", "expired", "loading", "error", "stale"].map((state) => ({
      v: viewports[0],
      screen: "accounts",
      state,
      currency: "USD",
    })),
    ...["zero", "free", "heavy"].map((state) => ({
      v: viewports[0],
      screen: "upgrade",
      state,
      currency: "USD",
    })),
    ...[
      "callback-uncredited",
      "callback-failed",
      "callback-error",
      "callback-success",
    ].map((state) => ({
      v: viewports[0],
      screen: "callback",
      state,
      currency: "NGN",
    })),
    ...viewports.slice(1).map((v) => ({
      v,
      screen: "billing",
      state: "topup-link",
      currency: v.mobile ? "NGN" : "USD",
    })),
    { v: viewports[0], screen: "pricing", state: "free", currency: "USD" },
    { v: viewports[0], screen: "pricing", state: "error", currency: "USD" },
  ];
  const scenarios = billingOnly
    ? viewports.flatMap((v) =>
        ["light", "dark"].flatMap((theme) =>
          [
            "active",
            "free",
            "elapsed",
            "expired-credit",
            "admin-ended",
            "loading",
            "error",
            "stale",
            "topup-link",
            "zero",
          ].map((state) => ({
            v,
            screen: "billing",
            state,
            theme,
            currency: v.mobile ? "NGN" : "USD",
          })),
        ),
      )
    : upgradeOnly
      ? viewports.flatMap((v) =>
          ["light", "dark"].flatMap((theme) =>
            ["active", "free", "heavy", "zero"].map((state) => ({
              v: v.width === 320 ? { ...v, height: 640 } : v,
              screen: "upgrade",
              state,
              theme,
              currency: v.mobile ? "NGN" : "USD",
            })),
          ),
        )
      : defaultScenarios;
  for (const {
    v,
    screen,
    state,
    currency,
    theme = v.mobile ? "light" : "dark",
  } of scenarios) {
    const page = await createPage(browser, origin, v);
    try {
      const query = new URLSearchParams({
        screen,
        state,
        currency,
        theme,
        checkout_id: "fixture-id",
      });
      if (state === "topup-link" || state === "topup-free")
        query.set("topup", "500");
      if (state === "topup-invalid") query.set("topup", "999");
      await page.navigate("/index.html?" + query);
      await page.wait(
        'document.querySelector("h1,[role=dialog],[role=alert]")||document.body.innerText.includes("Loading")||document.body.innerText.includes("Billing information unavailable")',
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (state === "elapsed")
        await page.wait('document.body.innerText.includes("Free Plan")');
      if (state === "expired-credit")
        await page.wait(
          'window.fixtureCalls.filter(c=>c.url==="/api/billing/me").length>=2 && [...document.querySelectorAll("button")].some(b=>b.textContent.trim()==="Retry" && !b.disabled)',
        );
      if (state === "stale") {
        await page.evaluate(
          screen === "accounts"
            ? 'window.fixtureRefresh("error","/api/auth/accounts")'
            : 'window.fixtureRefresh("error","/api/billing/me")',
        );
        if (screen === "accounts")
          await page.evaluate(
            'window.fixtureRefresh("error","/api/settings/sessions")',
          );
      }
      const data = await page.evaluate(
        `(()=>{const main=document.querySelector("main")||document.body,dialog=document.querySelector('[role=dialog]'),region=dialog||main;return {text:region.innerText,bodyOverflow:document.documentElement.scrollWidth>innerWidth,mainOverflow:main.scrollWidth>main.clientWidth,dialogOverflow:dialog?dialog.scrollWidth>dialog.clientWidth:false,dialogHeight:dialog?Math.round(dialog.getBoundingClientRect().height):null,mainHeight:Math.round(main.scrollHeight),layoutHeight:Math.round((main.querySelector("[data-billing-layout]")||main.firstElementChild)?.getBoundingClientRect().height||0),bodyScroll:dialog?Math.max(0,dialog.firstElementChild.scrollHeight-dialog.firstElementChild.clientHeight):null,buttons:[...region.querySelectorAll("button,a,select")].filter(e=>e.getClientRects().length).map(e=>({text:e.textContent.trim(),label:e.getAttribute("aria-label"),disabled:Boolean(e.disabled),height:Math.round(e.getBoundingClientRect().height),href:e.getAttribute("href")})),calls:window.fixtureCalls};})()`,
      );
      assert.equal(page.errors.length, 0, page.errors.join(" "));
      assert.equal(page.blockedOrigins.length, 0);
      assert.ok(data.calls.every((x) => x.method === "GET"));
      if (artifact)
        await writeFile(
          join(
            artifact,
            `${screen}-${v.width}-${state}-${currency}${upgradeOnly || billingOnly ? `-${theme}` : ""}.png`,
          ),
          await page.screenshot(),
        );
      if (!baseline) {
        if (screen === "accounts")
          await assertSettingsHeading(page, v, "Connected accounts");
        if (screen === "billing")
          await assertSettingsNavigationLabel(page, v, "Billing");
        assert.ok(
          !data.bodyOverflow && !data.mainOverflow && !data.dialogOverflow,
          JSON.stringify({ screen, state, data }),
        );
        if (billingOnly && ["free", "elapsed"].includes(state)) {
          assert.ok(data.text.includes("Free Plan"));
          assert.ok(data.text.includes("Starter credit does not renew"));
          assert.ok(data.text.includes("0.3 / 2"));
          assert.ok(data.text.includes("1 concurrent VM"));
          assert.ok(!data.buttons.some((b) => b.text === "Add credit"));
        }
        if (billingOnly && state === "expired-credit") {
          assert.ok(data.text.includes("Credit details updating."));
          assert.ok(
            data.buttons.some((b) => b.text === "Retry" && !b.disabled),
          );
          assert.ok(
            data.buttons.some((b) => b.text === "Add credit" && b.disabled),
          );
          await page.evaluate("window.fixtureRecover()");
          await page.evaluate(
            '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Retry").click()',
          );
          await page.wait(
            'document.body.innerText.includes("$8.00") && ![...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Add credit")?.disabled',
          );
          const attempts = await page.evaluate(
            'window.fixtureCalls.filter(c=>c.url==="/api/billing/me").length',
          );
          assert.ok(attempts >= 3, "Initial, automatic, and manual refresh");
        }
        if (billingOnly && state === "admin-ended") {
          assert.ok(data.text.includes("Pass ended · Admin access unchanged"));
          assert.ok(data.text.includes("$2.00"));
        }
        if (
          billingOnly &&
          ["active", "free", "elapsed", "admin-ended", "zero"].includes(state)
        ) {
          assert.ok(data.text.includes("This month"));
          assert.ok(data.text.includes("$1.23"));
          assert.ok(data.text.includes("$0.24"));
          assert.ok(data.text.includes("Purchased credit"));
        }
        if (billingOnly && state === "active") {
          await page.evaluate(
            '[...document.querySelectorAll("summary")].find(e=>e.textContent.includes("Model limits")).focus()',
          );
          await page.key("Enter");
          await page.wait(
            `document.querySelector("details[aria-label='Model credit usage limits']").open`,
          );
          assert.ok(
            (
              await page.evaluate(
                "document.querySelector(\"details[aria-label='Model credit usage limits']\").innerText",
              )
            ).includes(
              "Window limits can block requests even when credit remains",
            ),
          );
          await page.key("Enter");
        }
        if (screen === "accounts" && (state === "error" || state === "stale"))
          assert.ok(
            !data.buttons.some(
              (x) =>
                [
                  "Connect",
                  "Reconnect",
                  "Disconnect",
                  "Revoke other sessions",
                ].includes(x.text) && !x.disabled,
            ),
          );
        if (screen === "accounts") {
          if (state === "active") {
            assert.equal(
              data.calls.filter((x) => x.url === "/api/auth/accounts").length,
              1,
            );
            assert.ok(
              data.buttons.some(
                (x) => x.text === "Revoke other sessions" && !x.disabled,
              ),
            );
            assert.equal(
              data.buttons.filter((x) => x.text === "Disconnect" && !x.disabled)
                .length,
              2,
            );
          }
          if (state === "empty")
            assert.equal(
              data.buttons.filter((x) => x.text === "Connect" && !x.disabled)
                .length,
              3,
            );
          if (state === "error" || state === "stale") {
            assert.ok(
              data.text.includes(
                state === "stale"
                  ? "Could not refresh Vercel and Google connections."
                  : "Vercel and Google connection status is unavailable.",
              ),
            );
            assert.ok(
              data.text.includes(
                state === "stale"
                  ? "Could not refresh active sessions."
                  : "Could not load active sessions.",
              ),
            );
            const retry = async (text) => {
              await page.evaluate(
                `window.fixtureRecover();[...document.querySelectorAll("main [role=alert]")].find(e=>e.textContent.includes(${JSON.stringify(text)})).querySelector("button").focus()`,
              );
              await page.key("Enter");
            };
            await retry("Vercel and Google");
            await page.wait(
              '[...document.querySelectorAll("main button")].filter(b=>b.textContent.trim()==="Disconnect"&&!b.disabled).length===2',
            );
            await retry("active sessions");
            await page.wait(
              '[...document.querySelectorAll("main button")].some(b=>b.textContent.trim()==="Revoke other sessions"&&!b.disabled)',
            );
          }
        }
        if (screen === "billing" && state === "topup-link") {
          assert.ok(data.text.includes("Select top-up amount"));
          assert.equal(
            data.buttons.find((x) => x.label === "Checkout currency").disabled,
            false,
          );
          assert.equal(
            data.buttons.filter((x) => x.text.startsWith("+$")).length,
            4,
          );
          assert.ok(
            await page.evaluate(
              `(()=>{const r=document.querySelector("#billing-topup-picker").getBoundingClientRect();return r.top>=-1&&r.bottom<=innerHeight+1})()`,
            ),
          );
          // Closing a deep-linked picker is an explicit UI action and should stay closed.
          await page.evaluate(
            '[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Add credit").focus()',
          );
          await page.key("Enter");
          await page.wait('!document.querySelector("#billing-topup-picker")');
        }
        if (screen === "billing" && state === "stale")
          assert.ok(
            data.buttons.some((x) => x.text === "Add credit" && x.disabled),
          );
        if (screen === "pricing") {
          const assertVmCopy = async () => {
            const copy = await page.evaluate(
              `(()=>{const bullets=[...document.querySelectorAll('section[aria-label="Plans"] li')].map(e=>e.innerText.trim()),row=[...document.querySelectorAll('tbody tr')].find(e=>e.cells[0]?.innerText.trim()==='Concurrent Linux VMs');return {bullets,matrix:row?[...row.cells].slice(1).map(e=>e.innerText.trim()):[]};})()`,
            );
            assert.equal(
              copy.bullets.filter(
                (text) => text === "1 shared VM (1 vCPU · 4 GB · 100 GB)",
              ).length,
              2,
            );
            assert.ok(
              copy.bullets.includes(
                "3 concurrent VMs (1 vCPU · 4 GB · 100 GB)",
              ),
            );
            assert.ok(
              copy.bullets.includes(
                "6 concurrent VMs (8 vCPUs) · 1 / 2 / 4 vCPU up to 16 GB",
              ),
            );
            assert.deepEqual(copy.matrix, [
              "1 shared VM",
              "1 shared VM",
              "3",
              "6 VMs (8 active vCPUs)",
            ]);
          };
          await assertVmCopy();
          await page.evaluate(
            '[...document.querySelectorAll("[role=tab]")].find(e=>e.textContent.trim()==="7-day pass").click()',
          );
          await page.wait(
            '[...document.querySelectorAll("[role=tab]")].some(e=>e.textContent.trim()==="7-day pass"&&e.getAttribute("aria-selected")==="true")',
          );
          await assertVmCopy();
        }
        if (screen === "pricing" && state === "error") {
          assert.ok(data.text.includes("Checkout is paused"));
          assert.equal(
            data.buttons.filter(
              (x) =>
                /^Get (Sprint|Builder|Scale) pass$/.test(x.text) && x.disabled,
            ).length,
            3,
          );
          assert.ok(data.buttons.find((x) => x.text === "Retry").height >= 24);
        }
        if (screen === "callback") {
          const label = {
            "callback-pending": "Payment not yet confirmed",
            "callback-uncredited": "Payment not yet confirmed",
            "callback-failed": "Checkout failed",
            "callback-error": "Payment issue",
            "callback-success": "Credit top-up successful",
          }[state];
          assert.ok(data.text.includes(label));
          if (state !== "callback-success")
            assert.ok(
              !data.text.includes("Credit top-up successful") &&
                /do not pay again/i.test(data.text),
            );
          else
            assert.ok(
              data.text.includes("Added $5.00") && data.text.includes("$8.00"),
            );
        }
        if (
          screen === "billing" &&
          (state === "topup-invalid" || state === "topup-free")
        )
          assert.ok(!data.text.includes("Select top-up amount"));
      }
      if (screen === "billing" && state === "active") {
        await page.evaluate(
          '[...document.querySelectorAll("main button")].find(b=>b.textContent.trim()==="Add credit").focus()',
        );
        await page.key("Enter");
        await page.wait('document.querySelector("main select")');
        assert.equal(
          await page.evaluate('document.querySelector("main select").value'),
          currency,
        );
        assert.equal(
          await page.evaluate(
            '[...document.querySelectorAll("main button")].filter(b=>b.textContent.trim().startsWith("+$")).length',
          ),
          4,
        );
        if (artifact)
          await writeFile(
            join(artifact, `billing-picker-${v.width}-${currency}.png`),
            await page.screenshot(),
          );
      }
      if (upgradeOnly && screen === "upgrade" && !baseline) {
        if (state === "zero") {
          assert.ok(data.text.includes("Add Extra Credits to keep working."));
          assert.ok(!data.text.includes("Choose a one-time pass"));
          assert.ok(
            data.buttons.some((b) => b.href === "/settings/billing?topup=500"),
          );
          assert.ok(
            !data.buttons.some((b) =>
              b.href?.startsWith("/pricing?subscribe="),
            ),
          );
        } else {
          const tier =
            state === "active"
              ? "builder"
              : state === "free"
                ? "sprint"
                : "scale";
          const prices =
            currency === "NGN"
              ? { builder: "₦4,700", sprint: "₦2,000", scale: "₦10,800" }
              : { builder: "$3.50", sprint: "$1.50", scale: "$8.00" };
          const selection = data.buttons.find(
            (b) => b.href === `/pricing?subscribe=${tier}_weekly`,
          );
          assert.ok(
            selection?.text.includes(prices[tier]),
            JSON.stringify(selection),
          );
          assert.ok(data.text.includes("No automatic renewal."));
          assert.ok(
            data.text.includes(
              "unused pass credit; purchased Extra Credits are kept.",
            ),
          );
          assert.ok(
            await page.evaluate(
              `(()=>{const d=document.querySelector('[role=dialog]'), body=d.firstElementChild, rect=body.getBoundingClientRect(), notice=[...body.querySelectorAll('p')].find(p=>p.textContent.includes('No automatic renewal.')), n=notice.getBoundingClientRect(); return n.top>=rect.top-1&&n.bottom<=rect.bottom+1})()`,
            ),
            "Required weekly payment disclosure is clipped above the primary action",
          );
          assert.ok(
            data.buttons.some((b) => b.text === "7 days" && b.height >= 36),
          );
          assert.ok(
            data.buttons.some((b) => b.text === "1 month" && b.height >= 36),
          );
        }
      }
      if (
        screen === "upgrade" &&
        (state === "active" || state === "free" || state === "heavy")
      ) {
        await page.evaluate(
          '[...document.querySelectorAll("[role=dialog] button")].find(b=>b.textContent.trim()==="1 month").focus()',
        );
        await page.key("Enter");
        await page.wait(
          '[...document.querySelectorAll("[role=dialog] button")].some(b=>b.textContent.trim()==="1 month"&&b.getAttribute("aria-pressed")==="true")',
        );
        assert.ok(
          (
            await page.evaluate(
              'document.querySelector("[role=dialog]").innerText',
            )
          ).includes("One UTC calendar month"),
        );
        if (upgradeOnly && !baseline) {
          const tier =
            state === "active"
              ? "builder"
              : state === "free"
                ? "sprint"
                : "scale";
          const prices =
            currency === "NGN"
              ? { builder: "₦13,500", sprint: "₦5,400", scale: "₦33,500" }
              : { builder: "$10.00", sprint: "$4.00", scale: "$25.00" };
          const link = await page.evaluate(
            `document.querySelector('a[href="/pricing?subscribe=${tier}_monthly"]').textContent`,
          );
          assert.ok(link.includes(prices[tier]), link);
          assert.ok(
            await page.evaluate(
              `(()=>{const d=document.querySelector('[role=dialog]'), body=d.firstElementChild, rect=body.getBoundingClientRect(), notice=[...body.querySelectorAll('p')].find(p=>p.textContent.includes('No automatic renewal.')), n=notice.getBoundingClientRect(); return n.top>=rect.top-1&&n.bottom<=rect.bottom+1})()`,
            ),
            "Required monthly payment disclosure is clipped above the primary action",
          );
        }
        await page.key("Escape");
        await page.wait('!document.querySelector("[role=dialog]")');
      }
      assert.ok(
        (await page.evaluate("window.fixtureCalls")).every(
          (x) => x.method === "GET",
        ),
      );
      report.push({
        width: v.width,
        height: v.height,
        screen,
        state,
        currency,
        theme,
        ...data,
      });
      console.log(
        JSON.stringify({
          width: v.width,
          screen,
          state,
          currency,
          overflow:
            data.bodyOverflow || data.mainOverflow || data.dialogOverflow,
          buttons: data.buttons.filter((x) =>
            [
              "Connect",
              "Reconnect",
              "Disconnect",
              "Revoke other sessions",
              "Add credit",
              "Retry",
            ].includes(x.text),
          ),
          text: data.text.slice(0, 400),
        }),
      );
    } finally {
      await page.close();
    }
  }
  if (artifact)
    await writeFile(
      join(artifact, "report.json"),
      JSON.stringify(report, null, 2),
    );
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await rm(tmp, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
}
