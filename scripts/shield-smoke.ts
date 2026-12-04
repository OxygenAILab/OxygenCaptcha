import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { buildApp } from "../src/app.js";
import type { AppConfig, V5Config } from "../src/types.js";

const keyPair = generateKeyPairSync("ed25519");
const privateKey = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keyPair.publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64url");
const directory = mkdtempSync(join(tmpdir(), "oxygenchallenge-shield-smoke-"));
const privateKeyFile = join(directory, "edge-private.pem");
writeFileSync(privateKeyFile, privateKey, { mode: 0o600 });

const centralPort = 8896;
const shieldPort = 8897;
const host = "v5-captcha.oxygenai.top";
const ingressToken = randomBytes(32).toString("base64url");
const v5: V5Config = {
  databaseFile: join(directory, "v5.sqlite"),
  publicOrigin: `https://${host}`,
  policyVersion: "2026-12-03.1-smoke",
  sessionTtlSeconds: 300,
  auditRetentionDays: 30,
  clearanceTtlSeconds: 120,
  clearanceSecret: randomBytes(32),
  edgeMaxSkewSeconds: 30,
  edgeKeys: {
    "edge-hk2-01": {
      nodeId: "edge-hk2-01",
      publicKey,
      status: "active",
    },
  },
  edgeRequired: true,
  shieldRequired: true,
  banEnabled: false,
  banLadderSeconds: [30, 60],
  testMode: true,
  observeThreshold: 20,
  challengeThreshold: 40,
  allowTrustThreshold: 55,
  banTrustThreshold: 25,
  minChallengeSteps: 3,
  maxChallengeSteps: 8,
  rolloutDefault: "enforce",
  rolloutBySite: {},
  testChallengeTypes: ["human_check", "semantic_pick", "rotate_align"],
};
const config: AppConfig = {
  nodeEnv: "test",
  host: "127.0.0.1",
  port: centralPort,
  publicOrigin: `https://${host}`,
  challengeTtlSeconds: 120,
  tokenTtlSeconds: 120,
  maxAttempts: 3,
  rateLimitMax: 1000,
  tokenSeed: randomBytes(32),
  platformDataFile: join(directory, "platform.json"),
  sites: [
    {
      key: "oc_v5_test",
      secret: "oc_v5_test_secret_value",
      origins: ["https://app.test"],
      actions: ["submit", "authorize"],
    },
  ],
  v5,
};

const built = await buildApp({ config, logger: false });
await built.app.listen({ host: "127.0.0.1", port: centralPort });
const shield = spawn(process.execPath, ["dist/shield.js"], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    NODE_ENV: "production",
    OXY_SHIELD_HOST: "127.0.0.1",
    OXY_SHIELD_PORT: String(shieldPort),
    OXY_SHIELD_UPSTREAM: `http://127.0.0.1:${centralPort}`,
    OXY_SHIELD_UPSTREAM_HOST: host,
    OXY_SHIELD_ALLOWED_HOSTS: host,
    OXY_SHIELD_NODE_ID: "edge-hk2-01",
    OXY_SHIELD_REGION: "HK",
    OXY_SHIELD_KEY_ID: "edge-hk2-01",
    OXY_SHIELD_PRIVATE_KEY_FILE: privateKeyFile,
    OXY_SHIELD_INGRESS_TOKEN: ingressToken,
    OXY_SHIELD_HEARTBEAT_SECONDS: "10",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let shieldLog = "";
shield.stdout.on("data", (chunk) => {
  shieldLog += chunk.toString();
});
shield.stderr.on("data", (chunk) => {
  shieldLog += chunk.toString();
});

function shieldHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    host,
    origin: "https://app.test",
    "x-forwarded-host": host,
    "x-forwarded-proto": "https",
    "x-oc-shield-ingress-token": ingressToken,
    "x-oc-shield-host": host,
    "x-oc-shield-client-ip": "203.0.113.90",
    "x-oc-shield-country": "HK",
    "x-oc-shield-tls-version": "TLSv1.3",
    "x-oc-shield-alpn": "h2",
    "x-oc-shield-sni": host,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36",
    "x-oxygen-challenge-api-version": "5.2",
    ...extra,
  };
}

async function waitForShield(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${shieldPort}/shield/healthz`, {
        headers: { host },
      });
      if (response.ok) {
        return;
      }
    } catch {
      // Retry until the detached test process starts listening.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`shield did not start: ${shieldLog}`);
}

async function waitForReady(): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const response = await fetch(`http://127.0.0.1:${shieldPort}/shield/ready`, {
      headers: { host },
    });
    if (response.ok) {
      return response.json() as Promise<Record<string, unknown>>;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`shield did not become ready: ${shieldLog}`);
}

async function expectStatus(
  response: Response,
  expected: number,
  label: string,
): Promise<Record<string, unknown>> {
  const body = (await response.json()) as Record<string, unknown>;
  if (response.status !== expected) {
    throw new Error(
      `${label}: expected ${expected}, received ${response.status} ${JSON.stringify(body)}`,
    );
  }
  return body;
}

let centralClosed = false;
try {
  await waitForShield();
  const ready = await waitForReady();
  if (ready.status !== "ready") {
    throw new Error(`shield readiness is not reported: ${JSON.stringify(ready)}`);
  }
  const shieldMeta = await fetch(`http://127.0.0.1:${shieldPort}/shield/meta`, {
    headers: { host },
  });
  const shieldMetaBody = await expectStatus(shieldMeta, 200, "shield metadata");
  const capabilities = shieldMetaBody.capabilities as
    | Record<string, unknown>
    | undefined;
  if (capabilities?.shieldProof !== true || capabilities?.headerOrderHash !== false) {
    throw new Error(`shield metadata is inaccurate: ${JSON.stringify(shieldMetaBody)}`);
  }
  const payload = {
    siteKey: "oc_v5_test",
    action: "authorize",
    origin: "https://app.test",
    fingerprint: {
      compositeId: `fp_${randomBytes(18).toString("base64url")}`,
      confidence: 0.91,
    },
    clientContext: {
      timezone: "Asia/Hong_Kong",
      timezoneOffsetMinutes: -480,
      systemLanguage: "zh-HK",
      webdriver: false,
    },
  };

  const throughShield = await fetch(`http://127.0.0.1:${shieldPort}/v5/sessions`, {
    method: "POST",
    headers: shieldHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(payload),
  });
  const throughBody = await throughShield.json() as {
    sessionId?: string;
    edgeVerification?: { status?: string; nodeId?: string };
    error?: string;
  };
  if (throughShield.status !== 201 || throughBody.edgeVerification?.status !== "verified") {
    throw new Error(`shield session failed: ${throughShield.status} ${JSON.stringify(throughBody)}`);
  }

  const direct = await fetch(`http://127.0.0.1:${centralPort}/v5/sessions`, {
    method: "POST",
    headers: {
      host,
      origin: "https://app.test",
      "content-type": "application/json",
      "x-oxygen-challenge-api-version": "5.2",
    },
    body: JSON.stringify(payload),
  });
  if (direct.status !== 401) {
    throw new Error(`direct bypass was not rejected: ${direct.status} ${await direct.text()}`);
  }

  const notFound = await fetch(`http://127.0.0.1:${shieldPort}/v5/challenges/oc_missing`, {
    headers: shieldHeaders(),
  });
  if (notFound.status !== 404) {
    throw new Error(`shielded GET failed: ${notFound.status} ${await notFound.text()}`);
  }

  const malformed = await fetch(`http://127.0.0.1:${shieldPort}/v5/sessions`, {
    method: "POST",
    headers: shieldHeaders({ "content-type": "application/json" }),
    body: "{",
  });
  await expectStatus(malformed, 400, "malformed JSON");

  const wrongIngress = await fetch(`http://127.0.0.1:${shieldPort}/v5/meta`, {
    headers: shieldHeaders({
      "x-oc-shield-ingress-token": "wrong-ingress-token",
    }),
  });
  await expectStatus(wrongIngress, 403, "wrong ingress token");

  const missingClientIpHeaders = shieldHeaders();
  delete missingClientIpHeaders["x-oc-shield-client-ip"];
  const missingClientIp = await fetch(`http://127.0.0.1:${shieldPort}/v5/meta`, {
    headers: missingClientIpHeaders,
  });
  await expectStatus(missingClientIp, 400, "missing client IP");

  const deniedHost = await fetch(`http://127.0.0.1:${shieldPort}/v5/meta`, {
    headers: shieldHeaders({ "x-oc-shield-host": "denied.test" }),
  });
  await expectStatus(deniedHost, 421, "denied host");

  const oversized = await fetch(`http://127.0.0.1:${shieldPort}/v5/sessions`, {
    method: "POST",
    headers: shieldHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ padding: "x".repeat(131_073) }),
  });
  await expectStatus(oversized, 413, "oversized body");

  await built.app.close();
  centralClosed = true;
  const unavailable = await fetch(`http://127.0.0.1:${shieldPort}/v5/sessions`, {
    method: "POST",
    headers: shieldHeaders({ "content-type": "application/json" }),
    body: JSON.stringify(payload),
  });
  await expectStatus(unavailable, 502, "upstream unavailable");

  console.log(JSON.stringify({
    result: "v5.2 shield smoke passed",
    sessionId: throughBody.sessionId,
    edgeNode: throughBody.edgeVerification.nodeId,
    directStatus: direct.status,
    shieldedGetStatus: notFound.status,
    headerOrderHash: capabilities.headerOrderHash,
    readiness: ready.status,
    malformedJsonStatus: malformed.status,
    wrongIngressStatus: wrongIngress.status,
    missingClientIpStatus: missingClientIp.status,
    deniedHostStatus: deniedHost.status,
    oversizedStatus: oversized.status,
    upstreamUnavailableStatus: unavailable.status,
  }));
} finally {
  shield.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (!centralClosed) {
    await built.app.close();
  }
  rmSync(directory, { recursive: true, force: true });
}
