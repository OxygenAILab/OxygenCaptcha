import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { signEdgeContext, type EdgeContext } from "../src/v5/edge.js";
import {
  shieldProofHeaders,
  signShieldProof,
} from "../src/v5/shield-proof.js";

const base = (process.env.OXY_V5_BASE ?? "http://127.0.0.1:8795").replace(/\/$/, "");
const durationSeconds = Number(process.env.OXY_V5_SOAK_SECONDS ?? "600");
const intervalMs = Number(process.env.OXY_V5_SOAK_INTERVAL_MS ?? "10000");
const origin = process.env.OXY_V5_ORIGIN ?? "https://v5-captcha.oxygenai.top";
const keyId = process.env.OXY_V5_EDGE_KEY_ID ?? "edge-hk-test-01";
const nodeId = process.env.OXY_V5_EDGE_NODE_ID ?? "edge-hk-test-01";
const privateKeyPath = process.env.OXY_V5_EDGE_PRIVATE_KEY;
if (!privateKeyPath) {
  throw new Error("OXY_V5_EDGE_PRIVATE_KEY is required");
}
const privateKey = readFileSync(privateKeyPath, "utf8");
const host = new URL(base).host;

function digest(body: string): string {
  return `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
}

function edgeContext(): EdgeContext {
  const now = new Date();
  return signEdgeContext(
    {
      nodeId,
      region: "HK",
      sourceIp: "203.0.113.10",
      asn: 64500,
      country: "HK",
      observedAt: now.toISOString(),
      tls: {
        version: "TLSv1.3",
        alpn: "h2",
        ja4: "t13d1516h2_v5soak",
      },
      http: {
        version: "2",
        headerCount: 18,
        headerOrderHash: "sha256:v5-soak-header-order",
        h2SettingsHash: "sha256:v5-soak-h2-settings",
      },
      timing: {
        connectionMs: 20,
        tlsHandshakeMs: 45,
        requestStartOffsetMs: 70,
      },
      riskHints: {
        datacenter: false,
        proxy: false,
        tor: false,
        webFetchShape: false,
        headlessHeaderProfile: false,
      },
      resourceGraphScore: 92,
      keyId,
      timestamp: now.toISOString(),
      nonce: randomBytes(18).toString("base64url"),
    },
    privateKey,
  );
}

function headersFor(
  path: string,
  edge: EdgeContext,
  body: string,
): Record<string, string> {
  const observedAt = new Date();
  const proof = signShieldProof(
    {
      keyId: edge.keyId,
      timestamp: observedAt.toISOString(),
      nonce: randomBytes(18).toString("base64url"),
    },
    {
      method: "POST",
      path,
      host,
      origin,
      body: Buffer.from(body),
    },
    privateKey,
  );
  return {
    "Content-Type": "application/json",
    "X-Oxygen-Challenge-API-Version": "5.1",
    "X-OC-Edge-Key-Id": edge.keyId,
    "X-OC-Edge-Timestamp": edge.timestamp,
    "X-OC-Edge-Nonce": edge.nonce,
    "X-OC-Edge-Signature": edge.signature ?? "",
    "Content-Digest": digest(body),
    Origin: origin,
    ...shieldProofHeaders(proof),
  };
}

async function request(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; ms: number }> {
  const started = performance.now();
  const response = await fetch(`${base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(15_000),
  });
  await response.arrayBuffer();
  return { status: response.status, ms: performance.now() - started };
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * fraction))] ?? 0;
}

const latencies: number[] = [];
const failures: string[] = [];
const startedAt = Date.now();
const deadline = startedAt + Math.max(10, durationSeconds) * 1000;
let rounds = 0;
let lastHeartbeatAt = 0;

while (Date.now() < deadline) {
  rounds += 1;
  try {
    const health = await request("/healthz");
    latencies.push(health.ms);
    if (health.status !== 200) failures.push(`health:${health.status}`);

    const meta = await request("/v5/meta", {
      headers: { "X-Oxygen-Challenge-API-Version": "5.1" },
    });
    latencies.push(meta.ms);
    if (meta.status !== 200) failures.push(`meta:${meta.status}`);

    const edge = edgeContext();
    const body = JSON.stringify({
      siteKey: "oc_v5_test",
      action: "submit",
      origin,
      fingerprint: {
        compositeId: `fp_${randomBytes(18).toString("base64url")}`,
        confidence: 0.9,
      },
      clientContext: {
        timezone: "Asia/Hong_Kong",
        timezoneOffsetMinutes: -480,
        systemLanguage: "zh-HK",
        languages: ["zh-HK", "zh", "en"],
        platform: "Win32",
        webdriver: false,
        cookiesEnabled: true,
      },
      edge,
    });
    const session = await request("/v5/sessions", {
      method: "POST",
      headers: headersFor("/v5/sessions", edge, body),
      body,
    });
    latencies.push(session.ms);
    if (session.status !== 201) failures.push(`session:${session.status}`);

    if (Date.now() - lastHeartbeatAt >= 30_000) {
      const heartbeatEdge = edgeContext();
      const heartbeatBody = JSON.stringify({
        edge: heartbeatEdge,
        status: "healthy",
        activeConnections: 0,
        configVersion: "v5.1-soak",
      });
      const heartbeat = await request("/v5/edge/heartbeat", {
        method: "POST",
        headers: headersFor("/v5/edge/heartbeat", heartbeatEdge, heartbeatBody),
        body: heartbeatBody,
      });
      latencies.push(heartbeat.ms);
      if (heartbeat.status !== 200) failures.push(`heartbeat:${heartbeat.status}`);
      lastHeartbeatAt = Date.now();
    }
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) break;
  await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
}

const elapsedSeconds = (Date.now() - startedAt) / 1000;
const summary = {
  result: failures.length === 0 ? "v5.1 soak passed" : "v5.1 soak failed",
  base,
  rounds,
  elapsedSeconds,
  requests: latencies.length,
  failures,
  latencyMs: {
    p50: Math.round(percentile(latencies, 0.5)),
    p95: Math.round(percentile(latencies, 0.95)),
    p99: Math.round(percentile(latencies, 0.99)),
    max: Math.round(Math.max(0, ...latencies)),
  },
};
console.log(JSON.stringify(summary, null, 2));
if (failures.length > 0) {
  process.exit(1);
}
