import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  buildEdgeContext,
  buildShieldProof,
  contentDigest,
  injectEdgeIntoJsonBody,
} from "../src/shield/context.js";
import type { AppConfig, V5Config } from "../src/types.js";
import { shieldProofHeaders } from "../src/v5/shield-proof.js";
import { trustedRiskContext } from "../src/v5/trusted-context.js";

const temporaryDirectories: string[] = [];
const keyPair = generateKeyPairSync("ed25519");
const privateKey = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keyPair.publicKey
  .export({ type: "spki", format: "der" })
  .toString("base64url");

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "oxygenchallenge-shield-"));
  temporaryDirectories.push(directory);
  return directory;
}

function config(
  shieldRequired = true,
  edgeKeyOverrides: Partial<V5Config["edgeKeys"][string]> = {},
): AppConfig {
  const directory = temporaryDirectory();
  const v5: V5Config = {
    databaseFile: join(directory, "v5.sqlite"),
    publicOrigin: "https://v5-captcha.oxygenai.top",
    policyVersion: "2026-12-03.1-test",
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
        ...edgeKeyOverrides,
      },
    },
    edgeRequired: true,
    shieldRequired,
    banEnabled: false,
    banLadderSeconds: [5, 10, 30],
    testMode: true,
    observeThreshold: 20,
    challengeThreshold: 40,
    allowTrustThreshold: 55,
    banTrustThreshold: 60,
    minChallengeSteps: 3,
    maxChallengeSteps: 8,
    rolloutDefault: "enforce",
    rolloutBySite: {},
    testChallengeTypes: ["human_check", "semantic_pick", "rotate_align"],
  };
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 8787,
    publicOrigin: "https://v5-captcha.oxygenai.top",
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
}

function proofHeaders(input: {
  method: string;
  path: string;
  host: string;
  body?: Buffer;
}) {
  return shieldProofHeaders(
    buildShieldProof({
      keyId: "edge-hk2-01",
      privateKeyPem: privateKey,
      ...input,
    }),
  );
}

describe("v5.3 HK2 shield", () => {
  it("injects a signed edge context into JSON bodies", () => {
    const edge = buildEdgeContext({
      nodeId: "edge-hk2-01",
      region: "HK",
      keyId: "edge-hk2-01",
      privateKeyPem: privateKey,
      sourceIp: "203.0.113.44",
      country: "HK",
      tlsVersion: "TLSv1.3",
      alpn: "h2",
      sni: "v5-captcha.oxygenai.top",
      httpVersion: "2.0",
      headerNames: ["host", "user-agent", "origin"],
      userAgent: "Mozilla/5.0 Chrome/142.0.0.0",
    });
    const body = injectEdgeIntoJsonBody(
      Buffer.from(JSON.stringify({ siteKey: "oc_v5_test", action: "submit" })),
      edge,
    );
    expect(JSON.parse(body.toString("utf8"))).toMatchObject({
      siteKey: "oc_v5_test",
      edge: {
        nodeId: "edge-hk2-01",
        sourceIp: "203.0.113.44",
        http: { version: "2" },
      },
    });
    expect(edge.signature).toHaveLength(86);
    expect(contentDigest(body)).toMatch(/^sha-256=:[A-Za-z0-9+/]+=*:$/);
  });

  it("uses verified edge source values instead of the HK2 socket address", () => {
    const trusted = trustedRiskContext({
      edge: {
        nodeId: "edge-hk2-01",
        region: "HK",
        sourceIp: "198.51.100.24",
        country: "HK",
        observedAt: new Date().toISOString(),
        keyId: "edge-hk2-01",
        timestamp: new Date().toISOString(),
        nonce: randomBytes(18).toString("base64url"),
      },
      verification: { status: "verified", nodeId: "edge-hk2-01" },
      headers: {
        "cf-connecting-ip": "192.0.2.99",
        "x-forwarded-for": "192.0.2.99",
      },
      ip: "172.18.0.1",
    });
    expect(trusted.ip).toBe("198.51.100.24");
    expect(trusted.headers).toMatchObject({
      "cf-connecting-ip": "198.51.100.24",
      "x-forwarded-for": "198.51.100.24",
      "cf-ipcountry": "HK",
    });
  });

  it("rejects missing, tampered, and replayed shield proofs", async () => {
    const built = await buildApp({ config: config(), logger: false });
    const path = "/v5/challenges/oc_not_found";
    const host = "v5-captcha.oxygenai.top";
    const baseHeaders = {
      host,
      "x-forwarded-host": host,
      "x-forwarded-proto": "https",
      "x-oxygen-challenge-api-version": "5.3",
    };
    try {
      const missing = await built.app.inject({
        method: "GET",
        url: path,
        headers: baseHeaders,
      });
      expect(missing.statusCode).toBe(401);
      expect(missing.json()).toMatchObject({
        error: "SHIELD_PROOF_REQUIRED",
      });

      const validHeaders = proofHeaders({ method: "GET", path, host });
      const accepted = await built.app.inject({
        method: "GET",
        url: path,
        headers: { ...baseHeaders, ...validHeaders },
      });
      expect(accepted.statusCode).toBe(404);

      const replay = await built.app.inject({
        method: "GET",
        url: path,
        headers: { ...baseHeaders, ...validHeaders },
      });
      expect(replay.statusCode).toBe(409);
      expect(replay.json()).toMatchObject({
        error: "SHIELD_NONCE_REPLAYED",
      });

      const tamperedHeaders = proofHeaders({ method: "GET", path, host });
      const tampered = await built.app.inject({
        method: "GET",
        url: "/v5/challenges/oc_other",
        headers: { ...baseHeaders, ...tamperedHeaders },
      });
      expect(tampered.statusCode).toBe(401);
      expect(tampered.json()).toMatchObject({
        error: "SHIELD_SIGNATURE_INVALID",
      });
    } finally {
      await built.app.close();
    }
  });

  it("rejects shield keys outside their validity window", async () => {
    const path = "/v5/challenges/oc_not_found";
    const host = "v5-captcha.oxygenai.top";
    const baseHeaders = {
      host,
      "x-forwarded-host": host,
      "x-forwarded-proto": "https",
      "x-oxygen-challenge-api-version": "5.3",
    };
    const cases = [
      {
        expected: "SHIELD_KEY_NOT_YET_VALID",
        overrides: {
          notBefore: new Date(Date.now() + 60_000).toISOString(),
        },
      },
      {
        expected: "SHIELD_KEY_EXPIRED",
        overrides: {
          notAfter: new Date(Date.now() - 60_000).toISOString(),
        },
      },
    ];

    for (const item of cases) {
      const built = await buildApp({
        config: config(true, item.overrides),
        logger: false,
      });
      try {
        const response = await built.app.inject({
          method: "GET",
          url: path,
          headers: {
            ...baseHeaders,
            ...proofHeaders({ method: "GET", path, host }),
          },
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({ error: item.expected });
      } finally {
        await built.app.close();
      }
    }
  });
});
