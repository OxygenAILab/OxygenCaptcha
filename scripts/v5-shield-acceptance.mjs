import { mkdir, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";

const base = (process.env.OXY_V5_TEST_BASE || "https://v5-captcha.oxygenai.top").replace(/\/$/, "");
const host = new URL(base).hostname;
const edgeIp = process.env.OXY_V5_SHIELD_IP || "23.148.28.250";
const outputDirectory = resolve(import.meta.dirname, "../_devdocs/evidence/v5.3");
const startedAt = new Date();

function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function requestOnce(path, options = {}) {
  const started = performance.now();
  const target =
    path.startsWith("http://") || path.startsWith("https://")
      ? path
      : `${base}${path}`;
  const response = await fetch(target, {
    method: options.method || "GET",
    headers: options.headers,
    body: options.body,
    redirect: "manual",
    signal: AbortSignal.timeout(options.timeoutMs || 20_000),
  });
  const text = await response.text();
  let body = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // HTML and error pages are retained as text.
  }
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body,
    latencyMs: Math.round(performance.now() - started),
  };
}

async function request(path, options = {}) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await requestOnce(path, options);
    } catch (error) {
      lastError = error;
      if (attempt < 2) {
        await sleep(500 * (attempt + 1));
      }
    }
  }
  throw lastError;
}

function directEdgeIpRequest(path) {
  return new Promise((resolvePromise, reject) => {
    const req = httpsRequest(
      {
        hostname: edgeIp,
        port: 443,
        path,
        method: "GET",
        servername: host,
        rejectUnauthorized: false,
        headers: { Host: host },
        timeout: 20_000,
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => {
          resolvePromise({
            status: response.statusCode || 0,
            body: Buffer.concat(chunks).toString("utf8").slice(0, 1000),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("DIRECT_IP_TIMEOUT")));
    req.on("error", reject);
    req.end();
  });
}

function assertCheck(checks, name, condition, details) {
  checks.push({
    name,
    passed: Boolean(condition),
    details,
  });
}

async function main() {
  const checks = [];
  const health = await request("/shield/healthz");
  assertCheck(
    checks,
    "shield health",
    health.status === 200 && health.body?.status === "ok",
    { status: health.status, body: health.body },
  );

  const ready = await request("/shield/ready");
  assertCheck(
    checks,
    "shield readiness",
    ready.status === 200 && ready.body?.status === "ready",
    { status: ready.status, body: ready.body },
  );

  const shieldMeta = await request("/shield/meta");
  assertCheck(
    checks,
    "shield metadata",
    shieldMeta.status === 200 &&
      shieldMeta.body?.capabilities?.shieldProof === true &&
      shieldMeta.body?.capabilities?.headerOrderHash === false,
    { status: shieldMeta.status, body: shieldMeta.body },
  );

  const v5Meta = await request("/v5/meta", {
    headers: { "X-Oxygen-Challenge-API-Version": "5.3" },
  });
  assertCheck(
    checks,
    "v5 metadata through shield",
    v5Meta.status === 200 &&
      v5Meta.body?.apiVersion === "5.3" &&
      v5Meta.body?.supportedApiVersions?.includes("5.1") &&
      v5Meta.body?.supportedApiVersions?.includes("5.2") &&
      v5Meta.body?.supportedApiVersions?.includes("5.3") &&
      v5Meta.body?.shieldRequired === true &&
      v5Meta.body?.edgeProfile === "hk2-request-shield",
    {
      status: v5Meta.status,
      version: v5Meta.body?.version,
      apiVersion: v5Meta.body?.apiVersion,
      supportedApiVersions: v5Meta.body?.supportedApiVersions,
      shieldRequired: v5Meta.body?.shieldRequired,
      edgeProfile: v5Meta.body?.edgeProfile,
    },
  );

  const query = new URLSearchParams({
    siteKey: "oc_v5_test",
    action: "submit",
    origin: base,
  });
  const gate = await request(`/v5/gate?${query}`);
  assertCheck(
    checks,
    "shielded gate",
    gate.status === 200 && typeof gate.body === "string" && gate.body.includes("OxygenChallenge"),
    { status: gate.status, latencyMs: gate.latencyMs },
  );

  const directCentral = await request(
    `https://captcha.oxygenai.top/v5/gate?${query}`,
  );
  assertCheck(
    checks,
    "central direct bypass denied",
    directCentral.status === 401 &&
      directCentral.body?.error === "SHIELD_PROOF_REQUIRED",
    { status: directCentral.status, body: directCentral.body },
  );

  const directEdge = await directEdgeIpRequest("/shield/healthz");
  assertCheck(
    checks,
    "edge public IP denied",
    directEdge.status === 403,
    { status: directEdge.status },
  );

  const malformed = await request("/v5/sessions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Oxygen-Challenge-API-Version": "5.3",
      Origin: base,
    },
    body: "{",
  });
  assertCheck(
    checks,
    "malformed JSON rejected",
    malformed.status === 400 &&
      malformed.body?.error === "INVALID_JSON_BODY",
    { status: malformed.status, body: malformed.body },
  );

  const missingChallenge = await request("/v5/challenges/oc_missing", {
    headers: { "X-Oxygen-Challenge-API-Version": "5.3" },
  });
  assertCheck(
    checks,
    "shielded GET reaches API",
    missingChallenge.status === 404,
    { status: missingChallenge.status, body: missingChallenge.body },
  );

  const legacyVersion = await request("/v5/challenges/oc_missing", {
    headers: { "X-Oxygen-Challenge-API-Version": "5.1" },
  });
  assertCheck(
    checks,
    "v5.1 migration header accepted",
    legacyVersion.status === 404,
    { status: legacyVersion.status, body: legacyVersion.body },
  );

  const burstSize = Number.parseInt(
    process.env.OXY_V5_SHIELD_BURST || "80",
    10,
  );
  await sleep(5_000);
  const burstStarted = performance.now();
  const burst = await Promise.all(
    Array.from({ length: burstSize }, async () => {
      try {
        return await requestOnce("/v5/meta", {
          headers: { "X-Oxygen-Challenge-API-Version": "5.3" },
        });
      } catch (error) {
        return {
          status: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
  const statusCounts = {};
  for (const result of burst) {
    statusCounts[result.status] = (statusCounts[result.status] || 0) + 1;
  }
  assertCheck(
    checks,
    "edge burst rate limit",
    (statusCounts[200] || 0) > 0 && (statusCounts[429] || 0) > 0,
    {
      requests: burst.length,
      statusCounts,
      elapsedMs: Math.round(performance.now() - burstStarted),
    },
  );

  const summary = {
    result: checks.every((check) => check.passed)
      ? "v5.3 public shield acceptance passed"
      : "v5.3 public shield acceptance failed",
    base,
    edgeIp,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    checks,
  };
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(
    resolve(outputDirectory, "v5.3-hk2-shield-acceptance.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8",
  );
  console.log(JSON.stringify(summary, null, 2));
  if (!checks.every((check) => check.passed)) {
    process.exitCode = 1;
  }
}

await main();
