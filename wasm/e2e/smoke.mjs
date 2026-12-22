// End-to-end smoke test of the in-browser playground, driven with Playwright.
//
// Usage: node wasm/e2e/smoke.mjs <site-url> [--browser chromium|firefox] [--screenshots <dir>]
// e.g.   node wasm/e2e/smoke.mjs http://localhost:8001/
//
// The site must be served over http://localhost or HTTPS (service workers need a secure context).
//
// --first-visit <url> boots another copy of the playground first, in the same browser profile: use it to
// check that a PR preview works when the main site's service worker is already registered.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

// Resolve playwright from wasm/e2e/node_modules (npm ci) or from a global install (NODE_PATH).
const require = createRequire(import.meta.url);
const playwright = require("playwright");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    browser: { type: "string", default: "chromium" },
    screenshots: { type: "string" },
    "ignore-https-errors": { type: "boolean", default: false },
    "first-visit": { type: "string" },
  },
});
const SITE = new URL(positionals[0] ?? "http://localhost:8001/");
const BOOT_TIMEOUT = 120_000;

const launchOptions = {};
if (process.env.HTTPS_PROXY) {
  launchOptions.proxy = {
    server: process.env.HTTPS_PROXY,
    bypass: "localhost,127.0.0.1",
  };
}
if (values["ignore-https-errors"] && values.browser === "chromium") {
  launchOptions.args = ["--ignore-certificate-errors"];
}
const browser = await playwright[values.browser].launch(launchOptions);
const context = await browser.newContext({
  ignoreHTTPSErrors: values["ignore-https-errors"],
});
if (values.screenshots) mkdirSync(values.screenshots, { recursive: true });

const problems = [];
context.on("weberror", (error) =>
  problems.push(`page error: ${error.error().message}`),
);
context.on("response", (response) => {
  if (response.status() >= 500)
    problems.push(`HTTP ${response.status()} ${response.url()}`);
});
context.on("requestfailed", (request) => {
  const error = request.failure()?.errorText ?? "";
  // Navigations cut short by the next one are expected.
  if (!/ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i.test(error))
    problems.push(`failed: ${request.url()} ${error}`);
});

/** A playground tab: the shell page, plus helpers to drive the app in its iframe. */
async function openPlayground(hash = "", site = SITE) {
  const page = await context.newPage();
  page.on("console", (message) => {
    // 4xx responses are logged as errors too: the test checks statuses itself.
    if (
      message.type() === "error" &&
      !message.text().startsWith("Failed to load resource")
    )
      problems.push(`console: ${message.text()}`);
  });
  await page.goto(new URL(hash, site).href);
  await page
    .locator("#status")
    .waitFor({ state: "hidden", timeout: BOOT_TIMEOUT });
  const prefix = await page.evaluate(
    () => new URL(`app/`, location.href).pathname,
  );
  const frame = page.frames().find((f) => f.parentFrame() === page.mainFrame());
  await frame.waitForURL(/\/app\/[^/]+\//);
  await frame.waitForLoadState();
  const tab = {
    page,
    frame,
    /** Path of the iframe, relative to the Django mount point. */
    path: () =>
      new URL(frame.url()).pathname
        .replace(/^\/.*?\/app\/[^/]+/, "")
        .replace(/^\/app\/[^/]+/, ""),
    mount: () =>
      new URL(frame.url()).pathname.match(new RegExp(`^${prefix}[^/]+`))[0],
    /** Type a path into the address bar and wait for the iframe to load it. */
    async go(path) {
      await page.fill("#path", path);
      await Promise.all([
        frame.waitForNavigation(),
        page.click("#address button"),
      ]);
      await frame.waitForLoadState();
    },
    /** Do something in the iframe that navigates it, and wait for the new page. */
    async navigating(action) {
      await Promise.all([frame.waitForNavigation(), action()]);
      await frame.waitForLoadState();
    },
    /** fetch() from inside the app, returns [status, parsed JSON or text]. */
    async fetch(path, init = {}) {
      return frame.evaluate(
        async ([url, init]) => {
          const response = await fetch(url, init);
          const text = await response.text();
          try {
            return [response.status, JSON.parse(text)];
          } catch {
            return [response.status, text];
          }
        },
        [tab.mount() + path, init],
      );
    },
    async json(path) {
      const [status, body] = await tab.fetch(path, {
        headers: { accept: "application/json" },
      });
      assert.equal(status, 200, `GET ${path} -> ${status}`);
      return body;
    },
    async screenshot(name) {
      if (values.screenshots)
        await page.screenshot({ path: `${values.screenshots}/${name}.png` });
    },
  };
  return tab;
}

const steps = [];
function step(name, fn) {
  steps.push([name, fn]);
}

let a; // main tab

if (values["first-visit"]) {
  step(`first visit ${values["first-visit"]}`, async () => {
    const other = await openPlayground("", new URL(values["first-visit"]));
    assert.equal(other.path(), "/api/v1/");
    await other.page.close();
  });
}

step("boot lands on the API root", async () => {
  const t0 = Date.now();
  a = await openPlayground();
  console.log(`    booted in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  assert.equal(a.path(), "/api/v1/");
  assert.equal(await a.page.inputValue("#path"), "/api/v1/");
  assert.match(await a.frame.locator("h1").textContent(), /Api Root/);
  // Static files come from the site, and the CSS was applied.
  const navbar = await a.frame
    .locator(".navbar")
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.notEqual(navbar, "rgba(0, 0, 0, 0)", "Bootstrap CSS not loaded");
  await a.screenshot("01-root");
});

step("browse: hyperlinks, search, filters, ordering, pagination", async () => {
  await a.navigating(() =>
    a.frame.locator("a", { hasText: "/api/v1/books/" }).first().click(),
  );
  assert.equal(a.path(), "/api/v1/books/");
  assert.equal(await a.page.inputValue("#path"), "/api/v1/books/");
  assert.equal(new URL(a.page.url()).hash, "#/api/v1/books/");

  const search = await a.json("/api/v1/books/?search=asimov");
  assert.deepEqual(search.results.map((b) => b.title).sort(), [
    "Foundation",
    "I, Robot",
  ]);

  const ordered = await a.json("/api/v1/books/?ordering=-page_count");
  const pages = ordered.results.map((b) => b.page_count);
  assert.deepEqual(
    pages,
    [...pages].sort((x, y) => y - x),
  );

  const french = await a.json("/api/v1/books/?language=fr");
  assert.equal(french.count, 2);

  const paged = await a.json("/api/v1/copies/?page_size=5");
  assert.equal(paged.results.length, 5);
  assert.ok(
    paged.next.startsWith(`${SITE.origin}${a.mount()}/api/v1/copies/`),
    paged.next,
  );

  // The browsable API's filter form (a GET form inside the iframe).
  await a.go("/api/v1/books/?search=asimov");
  assert.match(await a.frame.locator("body").textContent(), /I, Robot/);
  await a.screenshot("02-search");
});

step("log in through the browsable API as reader", async () => {
  await a.navigating(() => a.frame.locator("a", { hasText: "Log in" }).click());
  assert.equal(a.path(), "/api-auth/login/");
  await a.frame.fill("#id_username", "reader");
  await a.frame.fill("#id_password", "password");
  await a.navigating(() =>
    a.frame
      .locator("form #submit-id-submit, form [type=submit]")
      .first()
      .click(),
  );
  // Back on the page we came from, logged in.
  assert.equal(a.path(), "/api/v1/books/");
  assert.match(await a.frame.locator(".navbar").textContent(), /reader/);
  assert.equal((await a.json("/api/v1/whoami/")).username, "reader");
  await a.go("/api/v1/whoami/");
  assert.match(await a.frame.locator("pre").last().textContent(), /"reader"/);
});

let loanId;
step("cursor pagination on loans", async () => {
  const loans = await a.json("/api/v1/loans/");
  assert.ok("next" in loans && !("count" in loans), "expected a cursor page");
  assert.equal(loans.results.length, 1);
});

step("create a loan with the raw data form (POST)", async () => {
  await a.go("/api/v1/loans/");
  await a.frame.click('a[href="#post-generic-content-form"]').catch(() => {}); // tab may already be active
  await a.frame.fill(
    "#post-generic-content-form textarea[name=_content]",
    '{"copy": 3}',
  );
  await a.navigating(() => a.frame.click("#post-generic-content-form button"));
  const response = await a.frame.locator(".response-info").textContent();
  assert.match(response, /HTTP 201 Created/);
  loanId = JSON.parse(
    await a.frame
      .locator(".response-info pre")
      .evaluate((el) => el.innerText.split("\n\n")[1]),
  ).id;
  assert.ok(loanId);
  await a.screenshot("03-loan-created");
});

step("return the loan with the `return` action (POST)", async () => {
  await a.go(`/api/v1/loans/${loanId}/return/`);
  await a.frame.fill(
    "#post-generic-content-form textarea[name=_content]",
    "{}",
  );
  await a.navigating(() => a.frame.click("#post-generic-content-form button"));
  assert.match(
    await a.frame.locator(".response-info").textContent(),
    /HTTP 200 OK[\s\S]*"is_active": false/,
  );
});

step("PUT and DELETE from the browsable API (AJAX + CSRF header)", async () => {
  const shelves = await a.json("/api/v1/shelves/?search=Secret");
  const shelf = shelves.results[0];
  await a.go(`/api/v1/shelves/${shelf.id}/`);

  // PUT through the raw data form: an AJAX request carrying X-CSRFToken. ajax-form.js then replaces the
  // document with the response (document.write, not a navigation).
  await a.frame.click('a[href="#put-generic-content-form"]');
  await a.frame.fill(
    "#put-generic-content-form textarea[name=_content]",
    JSON.stringify({
      name: "Not so secret",
      description: "",
      is_public: false,
    }),
  );
  await a.frame.click("#put-generic-content-form button:not([data-method])");
  await a.frame
    .locator(".response-info", { hasText: "Not so secret" })
    .waitFor();
  assert.match(
    await a.frame.locator(".response-info").textContent(),
    /HTTP 200 OK/,
  );

  // DELETE: button, then the confirmation modal.
  await a.frame.click("button[data-bs-target='#deleteModal']");
  await a.frame.click("#deleteModal button.btn-danger");
  await a.frame
    .locator(".response-info", { hasText: "204 No Content" })
    .waitFor();
  const [status] = await a.fetch(`/api/v1/shelves/${shelf.id}/`, {
    headers: { accept: "application/json" },
  });
  assert.equal(status, 404);
  await a.screenshot("04-deleted");
});

step("Swagger UI: Try it out", async () => {
  await a.go("/api/v1/docs/");
  const operation = a.frame.locator("#operations-books-books_list");
  await operation.waitFor({ timeout: 30_000 });
  await operation.locator(".opblock-summary").click();
  await operation.locator(".try-out__btn").click();
  await operation.locator(".execute").click();
  const status = operation
    .locator(".live-responses-table tbody .response-col_status")
    .first();
  await status.waitFor();
  assert.equal((await status.textContent()).trim(), "200");
  const curl = await operation.locator(".curl-command").textContent();
  assert.ok(curl.includes(`${a.mount()}/api/v1/books/`), curl);
  await a.screenshot("05-swagger");
});

step("Redoc renders", async () => {
  await a.go("/api/v1/redoc/");
  await a.frame
    .locator("h1", { hasText: "DRF Playground" })
    .waitFor({ timeout: 30_000 });
  await a.screenshot("06-redoc");
});

step("log out", async () => {
  await a.go("/api/v1/");
  await a.frame.locator(".navbar .dropdown-toggle").click();
  // `<a href="#">` that submits a POST form: the hash change alone counts as a navigation, so wait for the result.
  await a.frame.locator("text=Log out").click();
  await a.frame.locator(".navbar a", { hasText: "Log in" }).waitFor();
  assert.equal(a.path(), "/api/v1/");
});

step("token auth: POST /api/v1/auth/token/", async () => {
  const [status, body] = await a.fetch("/api/v1/auth/token/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "reader", password: "password" }),
  });
  assert.equal(status, 200, JSON.stringify(body));
  const [whoamiStatus, whoami] = await a.fetch("/api/v1/whoami/", {
    headers: {
      accept: "application/json",
      authorization: `Token ${body.token}`,
    },
  });
  assert.equal(whoamiStatus, 200);
  assert.equal(whoami.username, "reader");
});

step("Django admin as admin", async () => {
  await a.go("/admin/");
  assert.equal(a.path(), "/admin/login/");
  await a.frame.fill("#id_username", "admin");
  await a.frame.fill("#id_password", "password");
  await a.navigating(() => a.frame.click("input[type=submit]"));
  assert.equal(a.path(), "/admin/");
  await a.navigating(() =>
    a.frame
      .locator("a", { hasText: /^Books$/ })
      .first()
      .click(),
  );
  await a.navigating(() =>
    a.frame.locator("#result_list a", { hasText: "Kindred" }).click(),
  );
  await a.frame.fill("#id_title", "Kindred (edited)");
  await a.navigating(() => a.frame.click("input[name=_save]"));
  assert.match(
    await a.frame.locator(".messagelist").textContent(),
    /was changed successfully/,
  );
  await a.screenshot("07-admin");
  await a.navigating(() => a.frame.locator("#logout-form button").click());
  // LOGOUT_REDIRECT_URL sends the admin back to the API root too.
  assert.equal(a.path(), "/api/v1/");
  assert.match(await a.frame.locator(".navbar").textContent(), /Log in/);
});

let b; // second tab
step("two tabs keep independent data", async () => {
  b = await openPlayground();
  assert.notEqual(a.mount(), b.mount());
  const titles = async (tab) =>
    (await tab.json("/api/v1/books/?search=Kindred")).results.map(
      (x) => x.title,
    );
  assert.deepEqual(await titles(a), ["Kindred (edited)"]);
  assert.deepEqual(await titles(b), ["Kindred"]);
});

step("Reset data restores the seed and logs out", async () => {
  // Log in on tab A again so that reset has a session to forget.
  await a.go("/api-auth/login/");
  await a.frame.fill("#id_username", "reader");
  await a.frame.fill("#id_password", "password");
  await a.navigating(() =>
    a.frame.locator("form [type=submit]").first().click(),
  );
  assert.equal((await a.json("/api/v1/whoami/")).username, "reader");

  await a.navigating(() => a.page.click("#reset"));
  await a.page.locator("#reset:not([disabled])").waitFor();
  assert.deepEqual(
    (await a.json("/api/v1/books/?search=Kindred")).results.map((x) => x.title),
    ["Kindred"],
  );
  assert.equal(
    (await a.json("/api/v1/shelves/?search=Secret")).count,
    0,
    "private shelf hidden when logged out",
  );
  const [status] = await a.fetch("/api/v1/whoami/", {
    headers: { accept: "application/json" },
  });
  assert.ok([401, 403].includes(status), `whoami after reset -> ${status}`);
});

step("deep link through the hash", async () => {
  const c = await openPlayground("#/api/v1/books/?search=asimov");
  assert.equal(c.path(), "/api/v1/books/");
  assert.equal(new URL(c.frame.url()).search, "?search=asimov");
  assert.match(await c.frame.locator("body").textContent(), /Foundation/);
  assert.doesNotMatch(
    await c.frame.locator(".response-info").textContent(),
    /Brave New World/,
  );
  await c.page.close();
});

let failed = 0;
for (const [name, fn] of steps) {
  const before = problems.length;
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(
      `FAIL ${name}\n     ${String(error.stack ?? error)
        .split("\n")
        .slice(0, 6)
        .join("\n     ")}`,
    );
    for (const tab of [a, b]) {
      if (tab?.page && !tab.page.isClosed()) {
        await tab.page
          .screenshot({ path: `${values.screenshots ?? "."}/failure.png` })
          .catch(() => {});
        break;
      }
    }
  }
  for (const problem of problems.slice(before))
    console.log(`     ! ${problem}`);
  if (failed) break; // later steps depend on earlier ones
}
await browser.close();
console.log(
  failed
    ? `\n${failed} of ${steps.length} steps failed`
    : `\nAll ${steps.length} steps passed`,
);
process.exit(failed ? 1 : 0);
