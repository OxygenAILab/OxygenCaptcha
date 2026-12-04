import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { signEdgeContext, type EdgeContext } from "../src/v5/edge.js";
import {
  shieldProofHeaders,
  signShieldProof,
} from "../src/v5/shield-proof.js";

const base = (
  process.env.OXY_V5_BASE ?? "https://v5-captcha.oxygenai.top"
).replace(/\/$/, "");
const keyId = process.env.OXY_V5_EDGE_KEY_ID ?? "edge-hk-test-01";
const nodeId = process.env.OXY_V5_EDGE_NODE_ID ?? "edge-hk-test-01";
const shieldKeyId =
  process.env.OXY_V5_SHIELD_KEY_ID ??
  process.env.OXY_V5_EDGE_KEY_ID ??
  "edge-hk-test-01";
const privateKeyPath = process.env.OXY_V5_EDGE_PRIVATE_KEY;
if (!privateKeyPath) {
  throw new Error("OXY_V5_EDGE_PRIVATE_KEY is required");
}
const privateKey = readFileSync(privateKeyPath, "utf8");
const host = new URL(base).host;
const origin = process.env.OXY_V5_ORIGIN ?? "https://v5-captcha.oxygenai.top";

function sha256Digest(value: string): string {
  return `sha-256=:${createHash("sha256").update(value).digest("base64")}:`;
}

function edgeContext(input: {
  keyId?: string;
  nonce?: string;
  timestampOffsetMs?: number;
} = {}): EdgeContext {
  const now = new Date(Date.now() + (input.timestampOffsetMs ?? 0));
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
        ja4: "t13d1516h2_v5smoke",
      },
      http: {
        version: "2",
        headerCount: 18,
        headerOrderHash: "sha256:v5-smoke-header-order",
        h2SettingsHash: "sha256:v5-smoke-h2-settings",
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
      resourceGraphScore: 90,
      keyId: input.keyId ?? keyId,
      timestamp: now.toISOString(),
      nonce: input.nonce ?? randomBytes(18).toString("base64url"),
    },
    privateKey,
  );
}

function headersFor(
  path: string,
  edge: EdgeContext,
  body: string,
  digest = sha256Digest(body),
): Record<string, string> {
  const observedAt = new Date();
  const proof = signShieldProof(
    {
      keyId: shieldKeyId,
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
    "X-Oxygen-Challenge-API-Version": "5.3",
    "X-OC-Edge-Key-Id": edge.keyId,
    "X-OC-Edge-Timestamp": edge.timestamp,
    "X-OC-Edge-Nonce": edge.nonce,
    "X-OC-Edge-Signature": edge.signature ?? "",
    "Content-Digest": digest,
    Origin: origin,
    ...shieldProofHeaders(proof),
  };
}

async function request(path: string, body: string, headers: Record<string, string>) {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body,
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: response.status, body: json };
}

function sessionBody(edge: EdgeContext): string {
  return JSON.stringify({
    siteKey: "oc_v5_test",
    action: "authorize",
    origin: "https://v5-captcha.oxygenai.top",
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
}

const results: Array<Record<string, unknown>> = [];

const heartbeatEdge = edgeContext();
const heartbeatBody = JSON.stringify({
  edge: heartbeatEdge,
  status: "healthy",
  activeConnections: 0,
  configVersion: "v5.3-smoke",
});
const heartbeat = await request(
  "/v5/edge/heartbeat",
  heartbeatBody,
  headersFor("/v5/edge/heartbeat", heartbeatEdge, heartbeatBody),
);
results.push({ case: "heartbeat", ...heartbeat });

const sessionEdge = edgeContext();
const validBody = sessionBody(sessionEdge);
const validHeaders = headersFor("/v5/sessions", sessionEdge, validBody);
const valid = await request("/v5/sessions", validBody, validHeaders);
results.push({ case: "valid-signature", ...valid });

const replay = await request(
  "/v5/sessions",
  validBody,
  headersFor("/v5/sessions", sessionEdge, validBody),
);
results.push({ case: "nonce-replay", ...replay });

const tamperedEdge = { ...sessionEdge, sourceIp: "198.51.100.20" };
const tamperedBody = sessionBody(tamperedEdge);
const tampered = await request(
  "/v5/sessions",
  tamperedBody,
  headersFor("/v5/sessions", sessionEdge, tamperedBody),
);
results.push({ case: "source-ip-tamper", ...tampered });

const digestEdge = edgeContext();
const digestBody = sessionBody(digestEdge);
const digestMismatch = await request(
  "/v5/sessions",
  digestBody,
  headersFor(
    "/v5/sessions",
    digestEdge,
    digestBody,
    sha256Digest(`${digestBody} `),
  ),
);
results.push({ case: "content-digest-mismatch", ...digestMismatch });

const staleEdge = edgeContext({ timestampOffsetMs: -60_000 });
const staleBody = sessionBody(staleEdge);
const stale = await request(
  "/v5/sessions",
  staleBody,
  headersFor("/v5/sessions", staleEdge, staleBody),
);
results.push({ case: "stale-timestamp", ...stale });

const unknownEdge = edgeContext({ keyId: "edge-unknown" });
const unknownBody = sessionBody(unknownEdge);
const unknown = await request(
  "/v5/sessions",
  unknownBody,
  headersFor("/v5/sessions", unknownEdge, unknownBody),
);
results.push({ case: "unknown-key", ...unknown });

for (const result of results) {
  console.log(JSON.stringify(result));
}

const ok =
  heartbeat.status === 200 &&
  valid.status === 201 &&
  (valid.body as { edgeVerification?: { status?: string } }).edgeVerification
    ?.status === "verified" &&
  replay.status === 409 &&
  tampered.status === 409 &&
  digestMismatch.status === 409 &&
  stale.status === 409 &&
  unknown.status === 409;

if (!ok) {
  process.exit(1);
}
