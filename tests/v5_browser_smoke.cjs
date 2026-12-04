const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const base = (process.env.OXY_V5_TEST_BASE || "http://127.0.0.1:8796").replace(/\/$/, "");
const edgePath =
  process.env.OXY_EDGE_PATH ||
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const outputDirectory = path.resolve(__dirname, "..", "_devdocs", "evidence", "v5.2");
fs.mkdirSync(outputDirectory, { recursive: true });
const viewportWidth = Number(process.env.OXY_V5_VIEWPORT_WIDTH || 1280);
const viewportHeight = Number(process.env.OXY_V5_VIEWPORT_HEIGHT || 900);
const viewportLabel = `${viewportWidth}x${viewportHeight}`;
const resolveIp = process.env.OXY_V5_RESOLVE_IP;
const browserArgs = ["--disable-features=Translate"];
if (resolveIp) {
  const hostname = new URL(base).hostname;
  browserArgs.push(`--host-resolver-rules=MAP ${hostname} ${resolveIp}`);
}

function chooseSemanticAnswer(prompt) {
  if (prompt.includes("会飞")) return "bird";
  if (prompt.includes("水果")) return "apple";
  if (prompt.includes("2 + 3")) return "5";
  throw new Error(`Unknown semantic prompt: ${prompt}`);
}

async function moveNaturally(page, box, rounds = 60) {
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;
  for (let index = 0; index < rounds; index += 1) {
    const angle = index * 0.47;
    const radiusX = 60 + (index % 9) * 10;
    const radiusY = 30 + (index % 7) * 7;
    await page.mouse.move(
      centerX + Math.cos(angle) * radiusX,
      centerY + Math.sin(angle * 1.17) * radiusY,
      { steps: 2 },
    );
    if (index % 11 === 0) await page.waitForTimeout(12);
  }
}

async function submitChallengeAndWait(page, frame) {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/challenges\/[^/]+\/verify$/.test(response.url()),
    { timeout: 20000 },
  );
  await frame.locator("#oc-submit").click();
  const response = await responsePromise;
  const body = await response.json().catch(() => ({}));
  if (!response.ok()) {
    throw new Error(
      `Challenge verify failed: HTTP ${response.status()} ${JSON.stringify(body)}`,
    );
  }
  return body;
}

(async () => {
  const started = Date.now();
  const consoleErrors = [];
  const pageErrors = [];
  const failedResponses = [];
  const browser = await chromium.launch({
    executablePath: edgePath,
    headless: true,
    args: browserArgs,
  });
  const context = await browser.newContext({
    viewport: { width: viewportWidth, height: viewportHeight },
    locale: "zh-CN",
  });
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.stack || String(error)));
  page.on("response", (response) => {
    if (response.status() >= 400) {
      failedResponses.push(`${response.status()} ${response.url()}`);
    }
  });
  await page.goto(
    `${base}/v5/gate?siteKey=oc_v5_test&action=submit&origin=${encodeURIComponent(base)}`,
    { waitUntil: "networkidle" },
  );
  await page.locator("#gate-start").waitFor({ timeout: 20000 });
  await moveNaturally(
    page,
    {
      x: Math.max(20, viewportWidth * 0.16),
      y: Math.max(80, viewportHeight * 0.2),
      width: Math.max(260, viewportWidth * 0.62),
      height: Math.max(240, viewportHeight * 0.4),
    },
    80,
  );
  await page.locator("#gate-start").click();
  await page.locator("#guard iframe").waitFor({ timeout: 30000 });
  const frame = page.frameLocator("#guard iframe");

  await frame.locator("#oc-human-input").waitFor({ timeout: 20000 });
  await moveNaturally(
    page,
    (await page.locator("#guard iframe").boundingBox()) ?? {
      x: 220,
      y: 180,
      width: 760,
      height: 560,
    },
  );
  await page.waitForTimeout(1500);
  await frame.locator("#oc-human-check").click();
  await page.waitForTimeout(900);
  await submitChallengeAndWait(page, frame);

  await frame.locator(".oc-semantic-choice").first().waitFor({ timeout: 20000 });
  await moveNaturally(
    page,
    (await page.locator("#guard iframe").boundingBox()) ?? {
      x: 220,
      y: 180,
      width: 760,
      height: 560,
    },
  );
  const prompt = await frame.locator("#oc-prompt").innerText();
  const answer = chooseSemanticAnswer(prompt);
  await frame.locator(`.oc-semantic-choice[data-choice="${answer}"]`).click();
  await submitChallengeAndWait(page, frame);

  await frame.locator("#oc-rotate-slider").waitFor({ timeout: 20000 });
  await moveNaturally(
    page,
    (await page.locator("#guard iframe").boundingBox()) ?? {
      x: 220,
      y: 180,
      width: 760,
      height: 560,
    },
  );
  await frame.locator("#oc-rotate-slider").evaluate((slider) => {
    slider.value = "0";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(50);
  await submitChallengeAndWait(page, frame);
  await frame.locator('body[data-entry-state="success"]').waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  const screenshot = path.join(
    outputDirectory,
    `v5.2-browser-flow-${viewportLabel}.png`,
  );
  await page.screenshot({ path: screenshot, fullPage: true });

  const relevantConsoleErrors = consoleErrors.filter(
    (message) => !message.includes("static.cloudflareinsights.com"),
  );
  if (relevantConsoleErrors.length > 0) {
    throw new Error(`Console errors: ${JSON.stringify(relevantConsoleErrors)}`);
  }
  if (pageErrors.length > 0) {
    throw new Error(`Page errors: ${JSON.stringify(pageErrors)}`);
  }
  if (failedResponses.length > 0) {
    throw new Error(`Failed responses: ${JSON.stringify(failedResponses)}`);
  }
  console.log(
    JSON.stringify(
      {
        result: "v5.2 browser flow passed",
        viewport: viewportLabel,
        url: page.url(),
        consoleErrors: relevantConsoleErrors,
        pageErrors,
        failedResponses,
        screenshot,
        durationSeconds: (Date.now() - started) / 1000,
      },
      null,
      2,
    ),
  );
  await context.close();
  await browser.close();
})().catch((error) => {
  console.error(error.stack || error);
  process.exit(1);
});
