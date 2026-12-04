import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import type {
  AppConfig,
  ChallengeEvidence,
  ChallengeState,
  ChallengeType,
  V5Config,
} from "../src/types.js";
import { signEdgeContext, type EdgeContext } from "../src/v5/edge.js";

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
  const directory = mkdtempSync(join(tmpdir(), "oxygenchallenge-v5-"));
  temporaryDirectories.push(directory);
  return directory;
}

function makeConfig(
  v5Overrides: Partial<V5Config> = {},
  appOverrides: Partial<AppConfig> = {},
): AppConfig {
  const directory = temporaryDirectory();
  const v5: V5Config = {
    databaseFile: join(directory, "v5.sqlite"),
    publicOrigin: "https://v5.challenge.test",
    policyVersion: "2026-11-29.1-test",
    sessionTtlSeconds: 300,
    auditRetentionDays: 30,
    clearanceTtlSeconds: 120,
    clearanceSecret: randomBytes(32),
    edgeMaxSkewSeconds: 30,
    edgeKeys: {
      "edge-test-01": {
        nodeId: "edge-test-01",
        publicKey,
        status: "active",
      },
    },
    edgeRequired: true,
    shieldRequired: false,
    banEnabled: true,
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
    ...v5Overrides,
  };
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 8787,
    publicOrigin: "https://challenge.test",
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
    ...appOverrides,
  };
}

function contentDigest(rawBody: string | Buffer): string {
  return `sha-256=:${createHash("sha256").update(rawBody).digest("base64")}:`;
}

function browserHeaders(
  edge?: EdgeContext,
  rawBody?: string | Buffer,
  apiVersion = "5.3",
): Record<string, string> {
  const unique = randomBytes(12).toString("base64url");
  return {
    origin: "https://app.test",
    "content-type": "application/json",
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0.0.0 Safari/537.36",
    accept: "text/html,application/xhtml+xml",
    "accept-language": "zh-HK,zh;q=0.9,en;q=0.8",
    "sec-fetch-mode": "navigate",
    "sec-ch-ua": '"Chromium";v="142", "Google Chrome";v="142"',
    "sec-ch-ua-platform": '"Windows"',
    "x-oxygen-challenge-api-version": apiVersion,
    "x-test-nonce": unique,
    ...(edge
      ? {
          "x-oc-edge-key-id": edge.keyId,
          "x-oc-edge-timestamp": edge.timestamp,
          "x-oc-edge-nonce": edge.nonce,
          "x-oc-edge-signature": edge.signature ?? "",
          ...(rawBody !== undefined
            ? { "content-digest": contentDigest(rawBody) }
            : {}),
        }
      : {}),
  };
}

function edgeContext(input: {
  nonce?: string;
  timestampOffsetMs?: number;
  keyId?: string;
  webFetchShape?: boolean;
  headless?: boolean;
} = {}): EdgeContext {
  const now = new Date(Date.now() + (input.timestampOffsetMs ?? 0));
  return signEdgeContext(
    {
      nodeId: "edge-test-01",
      region: "HK",
      sourceIp: "203.0.113.10",
      asn: 64500,
      country: "HK",
      observedAt: now.toISOString(),
      tls: {
        version: "TLSv1.3",
        alpn: "h2",
        ja4: "t13d1516h2_test",
      },
      http: {
        version: "2",
        headerCount: 18,
        headerOrderHash: "sha256:header-order",
        h2SettingsHash: "sha256:h2-settings",
      },
      timing: {
        connectionMs: 18,
        tlsHandshakeMs: 42,
        requestStartOffsetMs: 64,
      },
      riskHints: {
        datacenter: false,
        proxy: false,
        tor: false,
        webFetchShape: input.webFetchShape ?? false,
        headlessHeaderProfile: input.headless ?? false,
      },
      resourceGraphScore: input.webFetchShape ? 5 : 92,
      keyId: input.keyId ?? "edge-test-01",
      timestamp: now.toISOString(),
      nonce: input.nonce ?? randomBytes(18).toString("base64url"),
    },
    privateKey,
  );
}

function behaviorWindow(sequence: number) {
  return {
    windowStart: new Date(Date.now() - 10_000).toISOString(),
    windowEnd: new Date().toISOString(),
    pageClass: "authorize",
    pointer: {
      sampleCount: 90 + sequence,
      durationMs: 12_000,
      pathLengthPx: 5400,
      netDisplacementPx: 1200,
      pathEfficiency: 0.22,
      speedP10: 2,
      speedP50: 12,
      speedP90: 34,
      accelP50: 1.2,
      accelP90: 9.4,
      jerkP90: 0.7,
      curvatureMean: 0.18,
      directionChanges: 24,
      pauseCount: 8,
      pauseTotalMs: 2200,
      clickDownP50Ms: 92,
      clickDownP90Ms: 180,
      coalescedRatio: 0.45,
      pointerTypes: ["mouse"],
    },
    keyboard: {
      keyCount: 42,
      downUpP50Ms: 88,
      downUpP90Ms: 150,
      flightP10Ms: 62,
      flightP50Ms: 140,
      flightP90Ms: 390,
      intervalEntropy: 3.5,
      overlapRatio: 0.16,
      backspaceRate: 0.05,
      compositionCount: 2,
      compositionP50Ms: 920,
      pasteRatio: 0,
      sampleConfidence: 0.9,
    },
    visible: true,
    focused: true,
    sampleConfidence: 0.92,
  };
}

function challengeBehavior(
  good = true,
): NonNullable<ChallengeEvidence["challengeBehavior"]> | undefined {
  if (!good) {
    return undefined;
  }
  return {
    pointer: {
      sampleCount: 55,
      durationMs: 5000,
      pathLengthPx: 2100,
      netDisplacementPx: 410,
      pathEfficiency: 0.2,
      speedP10: 2.4,
      speedP50: 11.5,
      speedP90: 31,
      accelP50: 1.1,
      accelP90: 8.2,
      jerkP90: 0.4,
      curvatureMean: 0.16,
      directionChanges: 12,
      pauseCount: 4,
      pauseTotalMs: 900,
      clickDownP50Ms: 95,
      clickDownP90Ms: 165,
      coalescedRatio: 0.3,
      pointerTypes: ["mouse"] as Array<"mouse" | "pen" | "touch">,
    },
    keyboard: {
      keyCount: 20,
      downUpP50Ms: 90,
      downUpP90Ms: 155,
      flightP10Ms: 70,
      flightP50Ms: 150,
      flightP90Ms: 360,
      intervalEntropy: 3.1,
      overlapRatio: 0.12,
      backspaceRate: 0.05,
      compositionCount: 1,
      compositionP50Ms: 840,
      pasteRatio: 0,
      sampleConfidence: 0.8,
    },
    firstActionDelayMs: 850,
    revisionCount: 1,
    sampleConfidence: 0.84,
  };
}

function evidenceFor(state: ChallengeState): ChallengeEvidence {
  if (state.type === "human_check" && state.humanCheck) {
    return {
      answer: "human",
      dwellMs: state.humanCheck.minDwellMs,
      challengeBehavior: challengeBehavior()!,
    };
  }
  if (state.type === "semantic_pick" && state.semanticPick) {
    return {
      answer: state.semanticPick.answer,
      challengeBehavior: challengeBehavior()!,
    };
  }
  if (state.type === "rotate_align") {
    return {
      angle: 0,
      challengeBehavior: challengeBehavior()!,
    };
  }
  throw new Error(`Unsupported v5 test challenge: ${state.type}`);
}

function stateFor(
  built: Awaited<ReturnType<typeof buildApp>>,
  challengeId: string,
): ChallengeState {
  const state = built.challenges.getForAsset(challengeId);
  if (!state) throw new Error("Challenge state not found");
  return state;
}

async function createSession(
  built: Awaited<ReturnType<typeof buildApp>>,
  edge = edgeContext(),
  clientContext: Record<string, unknown> = {
    timezone: "Asia/Hong_Kong",
    timezoneOffsetMinutes: -480,
    systemLanguage: "zh-HK",
    languages: ["zh-HK", "zh", "en"],
    platform: "Win32",
    webdriver: false,
    cookiesEnabled: true,
  },
  apiVersion = "5.3",
) {
  const payload = JSON.stringify({
    siteKey: "oc_v5_test",
    action: "authorize",
    origin: "https://app.test",
    fingerprint: {
      compositeId: `fp_${randomBytes(18).toString("base64url")}`,
      confidence: 0.9,
    },
    clientContext,
    edge,
  });
  return built.app.inject({
    method: "POST",
    url: "/v5/sessions",
    headers: browserHeaders(edge, payload, apiVersion),
    payload,
  });
}

async function addBehavior(
  built: Awaited<ReturnType<typeof buildApp>>,
  sessionId: string,
) {
  for (const sequence of [0, 1]) {
    const response = await built.app.inject({
      method: "POST",
      url: "/v5/telemetry",
      headers: browserHeaders(),
      payload: {
        sessionId,
        sequence,
        window: behaviorWindow(sequence),
      },
    });
    expect(response.statusCode).toBe(202);
  }
}

async function solveV5Challenge(
  built: Awaited<ReturnType<typeof buildApp>>,
  challengeId: string,
  goodBehavior = true,
) {
  let id = challengeId;
  for (let step = 0; step < 3; step += 1) {
    const state = stateFor(built, id);
    const evidence = evidenceFor(state);
    if (!goodBehavior) {
      delete evidence.challengeBehavior;
    }
    const response = await built.app.inject({
      method: "POST",
      url: `/v5/challenges/${id}/verify`,
      headers: browserHeaders(),
      payload: evidence,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<
      | { stepPassed: true; nextChallenge: { challengeId: string } }
      | { decision: "allow"; token: string }
      | { decision: "blocked"; incident: { id: string } }
      | { verified: false; code: string }
    >();
    if ("decision" in body) {
      return body;
    }
    if ("stepPassed" in body) {
      id = body.nextChallenge.challengeId;
      continue;
    }
    throw new Error(`Challenge failed: ${body.code}`);
  }
  throw new Error("Challenge did not finish");
}

describe("v5.3 API", () => {
  it("exposes v5.3 metadata while accepting v5.1 and v5.2 during migration", async () => {
    const built = await buildApp({ config: makeConfig(), logger: false });
    try {
      const meta = await built.app.inject({ method: "GET", url: "/v5/meta" });
      expect(meta.statusCode).toBe(200);
      expect(meta.json()).toMatchObject({
        apiVersion: "5.3",
        apiMajor: 5,
        apiMinor: 3,
        supportedApiVersions: ["5.1", "5.2", "5.3"],
        modelStatus: "heuristic-v0",
        calibrationStatus: "uncalibrated",
        rollout: {
          default: "enforce",
          bySite: { oc_v5_test: "enforce" },
        },
        edgeSupported: true,
      });
      const ready = await built.app.inject({
        method: "GET",
        url: "/v5/readyz",
      });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({
        status: "ready",
        database: "ok",
        rolloutDefault: "enforce",
      });
      const missing = await built.app.inject({
        method: "POST",
        url: "/v5/sessions",
        payload: {},
      });
      expect(missing.statusCode).toBe(426);
      expect(missing.json()).toMatchObject({
        error: "api_version_required",
        required_version: "5.3",
        supported_versions: ["5.1", "5.2", "5.3"],
      });
      const legacy = await createSession(built, edgeContext(), undefined, "5.1");
      expect(legacy.statusCode).toBe(201);
      expect(legacy.json()).toMatchObject({
        apiVersion: "5.3",
        policy: { rolloutMode: "enforce" },
      });
      const legacy52 = await createSession(
        built,
        edgeContext(),
        undefined,
        "5.2",
      );
      expect(legacy52.statusCode).toBe(201);
      expect(legacy52.json()).toMatchObject({
        apiVersion: "5.3",
        policy: { rolloutMode: "enforce" },
      });
      const docs = await built.app.inject({ method: "GET", url: "/docs/v5" });
      expect(docs.statusCode).toBe(200);
      expect(docs.body).toContain("v5.3 风险协同 API");
      expect(docs.body).toContain("Content-Digest");
    } finally {
      await built.app.close();
    }
  });

  it("rate-limits repeated v5 discovery and API traffic", async () => {
    const built = await buildApp({
      config: makeConfig({}, { rateLimitMax: 2 }),
      logger: false,
    });
    try {
      const statuses: number[] = [];
      for (let index = 0; index < 3; index += 1) {
        const response = await built.app.inject({
          method: "GET",
          url: "/v5/meta",
        });
        statuses.push(response.statusCode);
      }
      expect(statuses).toEqual([200, 200, 429]);
    } finally {
      await built.app.close();
    }
  });

  it("does not expose the v5 demo page in production-like mode", async () => {
    const built = await buildApp({
      config: makeConfig({ testMode: false }),
      logger: false,
    });
    try {
      const response = await built.app.inject({
        method: "GET",
        url: "/v5/demo",
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await built.app.close();
    }
  });

  it("verifies signed edge context and rejects tampering or replay", async () => {
    const built = await buildApp({ config: makeConfig(), logger: false });
    try {
      const edge = edgeContext();
      const created = await createSession(built, edge);
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({
        edgeVerification: { status: "verified", nodeId: "edge-test-01" },
      });

      const replay = await createSession(built, edge);
      expect(replay.statusCode).toBe(409);
      expect(replay.json()).toMatchObject({
        edgeVerification: { status: "invalid", reason: "EDGE_NONCE_REPLAYED" },
      });

      const valid = edgeContext();
      const tampered = { ...valid, sourceIp: "198.51.100.20" };
      const invalid = await createSession(built, tampered);
      expect(invalid.statusCode).toBe(409);
      expect(invalid.json()).toMatchObject({
        edgeVerification: { status: "invalid", reason: "EDGE_SIGNATURE_INVALID" },
      });

      const stale = await createSession(
        built,
        edgeContext({ timestampOffsetMs: -31_000 }),
      );
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({
        edgeVerification: {
          status: "stale",
          reason: "EDGE_TIMESTAMP_OUT_OF_WINDOW",
        },
      });

      const unknown = await createSession(
        built,
        edgeContext({ keyId: "edge-unknown" }),
      );
      expect(unknown.statusCode).toBe(409);
      expect(unknown.json()).toMatchObject({
        edgeVerification: { status: "invalid", reason: "UNKNOWN_EDGE_KEY" },
      });
    } finally {
      await built.app.close();
    }
  });

  it("requires and validates the edge Content-Digest", async () => {
    const built = await buildApp({ config: makeConfig(), logger: false });
    try {
      const edge = edgeContext();
      const payload = JSON.stringify({
        siteKey: "oc_v5_test",
        action: "authorize",
        origin: "https://app.test",
        fingerprint: {
          compositeId: `fp_${randomBytes(18).toString("base64url")}`,
          confidence: 0.9,
        },
        edge,
      });
      const headers = browserHeaders(edge, payload);
      const missingHeaders = { ...headers };
      delete missingHeaders["content-digest"];
      const missing = await built.app.inject({
        method: "POST",
        url: "/v5/sessions",
        headers: missingHeaders,
        payload,
      });
      expect(missing.statusCode).toBe(409);
      expect(missing.json()).toMatchObject({
        edgeVerification: {
          status: "invalid",
          reason: "CONTENT_DIGEST_REQUIRED",
        },
      });

      const mismatch = await built.app.inject({
        method: "POST",
        url: "/v5/sessions",
        headers: {
          ...headers,
          "content-digest": contentDigest(`${payload} `),
        },
        payload,
      });
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json()).toMatchObject({
        edgeVerification: {
          status: "invalid",
          reason: "CONTENT_DIGEST_MISMATCH",
        },
      });

      const accepted = await built.app.inject({
        method: "POST",
        url: "/v5/sessions",
        headers,
        payload,
      });
      expect(accepted.statusCode).toBe(201);
      expect(accepted.json()).toMatchObject({
        edgeVerification: { status: "verified" },
      });
    } finally {
      await built.app.close();
    }
  });

  it("allows an absent optional edge but rejects an explicitly invalid edge", async () => {
    const built = await buildApp({
      config: makeConfig({ edgeRequired: false }),
      logger: false,
    });
    try {
      const directPayload = JSON.stringify({
        siteKey: "oc_v5_test",
        action: "authorize",
        origin: "https://app.test",
        fingerprint: {
          compositeId: `fp_${randomBytes(18).toString("base64url")}`,
          confidence: 0.9,
        },
      });
      const direct = await built.app.inject({
        method: "POST",
        url: "/v5/sessions",
        headers: browserHeaders(),
        payload: directPayload,
      });
      expect(direct.statusCode).toBe(201);
      expect(direct.json()).toMatchObject({
        edgeVerification: { status: "absent" },
      });

      const edge = edgeContext();
      const invalidEdge = { ...edge, sourceIp: "198.51.100.30" };
      const invalidPayload = JSON.stringify({
        siteKey: "oc_v5_test",
        action: "authorize",
        origin: "https://app.test",
        fingerprint: {
          compositeId: `fp_${randomBytes(18).toString("base64url")}`,
          confidence: 0.9,
        },
        edge: invalidEdge,
      });
      const invalid = await built.app.inject({
        method: "POST",
        url: "/v5/sessions",
        headers: browserHeaders(edge, invalidPayload),
        payload: invalidPayload,
      });
      expect(invalid.statusCode).toBe(409);
      expect(invalid.json()).toMatchObject({
        edgeVerification: {
          status: "invalid",
          reason: "EDGE_SIGNATURE_INVALID",
        },
      });
    } finally {
      await built.app.close();
    }
  });

  it("creates a low-risk session, accepts telemetry, and returns a decision", async () => {
    const built = await buildApp({ config: makeConfig(), logger: false });
    try {
      const edge = edgeContext();
      const created = await createSession(built, edge);
      const sessionId = created.json<{ sessionId: string }>().sessionId;
      await addBehavior(built, sessionId);
      const assessed = await built.app.inject({
        method: "POST",
        url: "/v5/assess",
        headers: browserHeaders(),
        payload: {
          sessionId,
          siteKey: "oc_v5_test",
          action: "authorize",
          requestContext: {
            path: "/authorize",
            method: "GET",
            navigation: true,
            protectedAction: false,
          },
        },
      });
      expect(assessed.statusCode).toBe(200);
      expect(assessed.json()).toMatchObject({
        apiVersion: "5.3",
        decision: "allow",
        observedDecision: "allow",
        rollout: {
          mode: "enforce",
          shadow: false,
          enforced: true,
        },
        scores: {
          behaviorNaturalness: expect.any(Number),
          trajectoryMatch: expect.any(Number),
          challengeConsistency: expect.any(Number),
        },
      });
    } finally {
      await built.app.close();
    }
  });

  it("runs three-step challenge flow and consumes the token once", async () => {
    const built = await buildApp({
      config: makeConfig({ challengeThreshold: 0, observeThreshold: 0 }),
      logger: false,
    });
    try {
      const edge = edgeContext();
      const created = await createSession(built, edge);
      const sessionId = created.json<{ sessionId: string }>().sessionId;
      await addBehavior(built, sessionId);
      const assessed = await built.app.inject({
        method: "POST",
        url: "/v5/assess",
        headers: browserHeaders(),
        payload: {
          sessionId,
          siteKey: "oc_v5_test",
          action: "authorize",
          requestContext: {
            path: "/authorize",
            method: "POST",
            protectedAction: true,
          },
        },
      });
      expect(assessed.statusCode).toBe(200);
      const body = assessed.json<{
        decision: string;
        challenge: { challengeId: string; totalSteps: number };
      }>();
      expect(body.decision).toBe("challenge");
      expect(body.challenge.totalSteps).toBe(3);
      const solved = await solveV5Challenge(
        built,
        body.challenge.challengeId,
        true,
      );
      expect("decision" in solved && solved.decision).toBe("allow");
      if (!("token" in solved)) throw new Error("Token missing");
      const verified = await built.app.inject({
        method: "POST",
        url: "/v5/siteverify",
        headers: browserHeaders(),
        payload: {
          secret: "oc_v5_test_secret_value",
          response: solved.token,
          action: "authorize",
        },
      });
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({
        verified: true,
        decision: "allow",
        assuranceLevel: "A1",
      });
      const replay = await built.app.inject({
        method: "POST",
        url: "/v5/siteverify",
        headers: browserHeaders(),
        payload: {
          secret: "oc_v5_test_secret_value",
          response: solved.token,
          action: "authorize",
        },
      });
      expect(replay.json()).toMatchObject({
        verified: false,
        code: "TOKEN_REPLAYED",
      });
    } finally {
      await built.app.close();
    }
  });

  it("records shadow decisions without enforcing them and exposes metrics", async () => {
    const built = await buildApp({
      config: makeConfig({
        challengeThreshold: 0,
        observeThreshold: 0,
        rolloutDefault: "shadow",
      }),
      logger: false,
    });
    try {
      const edge = edgeContext({ webFetchShape: true, headless: true });
      const created = await createSession(built, edge);
      const sessionId = created.json<{ sessionId: string }>().sessionId;
      await addBehavior(built, sessionId);
      const assessed = await built.app.inject({
        method: "POST",
        url: "/v5/assess",
        headers: browserHeaders(),
        payload: {
          sessionId,
          siteKey: "oc_v5_test",
          action: "authorize",
          requestContext: {
            path: "/authorize",
            method: "POST",
            protectedAction: true,
          },
        },
      });
      expect(assessed.statusCode).toBe(200);
      expect(assessed.json()).toMatchObject({
        apiVersion: "5.3",
        decision: "observe",
        observedDecision: "challenge",
        rollout: {
          mode: "shadow",
          shadow: true,
          enforced: false,
        },
      });
      expect(assessed.json()).not.toHaveProperty("challenge");
      expect(assessed.json()).not.toHaveProperty("clearanceToken");

      const metrics = await built.app.inject({
        method: "POST",
        url: "/v5/metrics/summary",
        headers: {
          ...browserHeaders(),
          "x-oc-site-secret": "oc_v5_test_secret_value",
        },
        payload: { siteKey: "oc_v5_test" },
      });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.json()).toMatchObject({
        apiVersion: "5.3",
        siteKey: "oc_v5_test",
        rolloutMode: "shadow",
        total: 1,
        observedDecisions: { challenge: 1 },
        effectiveDecisions: { observe: 1 },
        rolloutModes: { shadow: 1 },
      });
    } finally {
      await built.app.close();
    }
  });

  it("disables v5 session creation when the site rollout is off", async () => {
    const built = await buildApp({
      config: makeConfig({ rolloutDefault: "off" }),
      logger: false,
    });
    try {
      const response = await createSession(built);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: "V5_ROLLOUT_DISABLED",
      });
    } finally {
      await built.app.close();
    }
  });

  it("keeps shadow enforcement false when the observed decision is observe", async () => {
    const built = await buildApp({
      config: makeConfig({
        challengeThreshold: 100,
        observeThreshold: 0,
        rolloutDefault: "shadow",
      }),
      logger: false,
    });
    try {
      const created = await createSession(built, edgeContext());
      const sessionId = created.json<{ sessionId: string }>().sessionId;
      await addBehavior(built, sessionId);
      const assessed = await built.app.inject({
        method: "POST",
        url: "/v5/assess",
        headers: browserHeaders(),
        payload: {
          sessionId,
          siteKey: "oc_v5_test",
          action: "authorize",
          requestContext: {
            path: "/authorize",
            method: "POST",
            protectedAction: true,
          },
        },
      });
      expect(assessed.statusCode).toBe(200);
      expect(assessed.json()).toMatchObject({
        decision: "observe",
        observedDecision: "observe",
        rollout: { mode: "shadow", shadow: true, enforced: false },
      });
    } finally {
      await built.app.close();
    }
  });

  it("persists and audits per-site rollout overrides with safe reset", async () => {
    const config = makeConfig({ rolloutDefault: "enforce" });
    let first: Awaited<ReturnType<typeof buildApp>> | undefined;
    let second: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      first = await buildApp({ config, logger: false });
      const authHeaders = {
        ...browserHeaders(),
        "x-oc-site-secret": "oc_v5_test_secret_value",
        "x-oc-operator": "test-operator",
      };
      const initial = await first.app.inject({
        method: "GET",
        url: "/v5/rollout/oc_v5_test",
        headers: authHeaders,
      });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({
        apiVersion: "5.3",
        siteKey: "oc_v5_test",
        mode: "enforce",
        source: "environment",
      });

      const unconfirmed = await first.app.inject({
        method: "PUT",
        url: "/v5/rollout/oc_v5_test",
        headers: authHeaders,
        payload: {
          mode: "enforce",
          ttlSeconds: 600,
          reason: "unconfirmed enforce window",
        },
      });
      expect(unconfirmed.statusCode).toBe(409);
      expect(unconfirmed.json()).toMatchObject({
        error: "ROLLOUT_CONFIRMATION_REQUIRED",
      });

      const excessiveEnforce = await first.app.inject({
        method: "PUT",
        url: "/v5/rollout/oc_v5_test",
        headers: authHeaders,
        payload: {
          mode: "enforce",
          ttlSeconds: 3_601,
          reason: "excessive enforce window",
          confirm: true,
        },
      });
      expect(excessiveEnforce.statusCode).toBe(400);
      expect(excessiveEnforce.json()).toMatchObject({
        error: "ROLLOUT_TTL_TOO_LONG",
      });

      const updated = await first.app.inject({
        method: "PUT",
        url: "/v5/rollout/oc_v5_test",
        headers: authHeaders,
        payload: {
          mode: "shadow",
          ttlSeconds: 600,
          reason: "shadow calibration window",
        },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({
        mode: "shadow",
        source: "override",
        override: {
          mode: "shadow",
          updatedBy: "test-operator",
          reason: "shadow calibration window",
        },
        latestChange: { mode: "shadow", actor: "test-operator" },
      });

      const session = await createSession(first);
      expect(session.statusCode).toBe(201);
      expect(session.json()).toMatchObject({
        policy: { rolloutMode: "shadow" },
      });

      const metrics = await first.app.inject({
        method: "POST",
        url: "/v5/metrics/summary",
        headers: authHeaders,
        payload: { siteKey: "oc_v5_test" },
      });
      expect(metrics.statusCode).toBe(200);
      expect(metrics.json()).toMatchObject({
        rolloutMode: "shadow",
        rolloutSource: "override",
        latestRolloutChange: { mode: "shadow" },
      });

      await first.app.close();
      first = undefined;
      second = await buildApp({ config, logger: false });
      const persisted = await second.app.inject({
        method: "GET",
        url: "/v5/rollout/oc_v5_test",
        headers: authHeaders,
      });
      expect(persisted.json()).toMatchObject({
        mode: "shadow",
        source: "override",
      });

      const reset = await second.app.inject({
        method: "DELETE",
        url: "/v5/rollout/oc_v5_test",
        headers: authHeaders,
        payload: { reason: "return to environment default" },
      });
      expect(reset.statusCode).toBe(200);
      expect(reset.json()).toMatchObject({
        mode: "enforce",
        source: "environment",
        override: null,
      });

      const unauthorized = await second.app.inject({
        method: "GET",
        url: "/v5/rollout/oc_v5_test",
        headers: browserHeaders(),
      });
      expect(unauthorized.statusCode).toBe(401);
    } finally {
      await first?.app.close();
      await second?.app.close();
    }
  });

  it("continues persisted challenges after restart and verifies the token after another restart", async () => {
    const config = makeConfig({
      challengeThreshold: 0,
      observeThreshold: 0,
    });
    let first: Awaited<ReturnType<typeof buildApp>> | undefined;
    let second: Awaited<ReturnType<typeof buildApp>> | undefined;
    let third: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      first = await buildApp({ config, logger: false });
      const created = await createSession(first, edgeContext());
      const sessionId = created.json<{ sessionId: string }>().sessionId;
      await addBehavior(first, sessionId);
      const assessed = await first.app.inject({
        method: "POST",
        url: "/v5/assess",
        headers: browserHeaders(),
        payload: {
          sessionId,
          siteKey: "oc_v5_test",
          action: "authorize",
          requestContext: {
            path: "/authorize",
            method: "POST",
            protectedAction: true,
          },
        },
      });
      const challengeId = assessed.json<{
        challenge: { challengeId: string };
      }>().challenge.challengeId;
      await first.app.close();
      first = undefined;

      second = await buildApp({ config, logger: false });
      const restored = await second.app.inject({
        method: "GET",
        url: `/v5/challenges/${challengeId}`,
        headers: browserHeaders(),
      });
      expect(restored.statusCode).toBe(200);
      const solved = await solveV5Challenge(second, challengeId, true);
      if (!("token" in solved)) throw new Error("Token missing");
      const token = solved.token;
      await second.app.close();
      second = undefined;

      third = await buildApp({ config, logger: false });
      const verified = await third.app.inject({
        method: "POST",
        url: "/v5/siteverify",
        headers: browserHeaders(),
        payload: {
          secret: "oc_v5_test_secret_value",
          response: token,
          action: "authorize",
        },
      });
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({
        verified: true,
        decision: "allow",
        metadata: { apiVersion: "5.3" },
      });
    } finally {
      await first?.app.close();
      await second?.app.close();
      await third?.app.close();
    }
  });

  it("accepts a legacy widget token after restart exactly once", async () => {
    const config = makeConfig();
    const first = await buildApp({ config, logger: false });
    let firstClosed = false;
    let built: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      const token = first.tokens.issue({
        siteKey: "oc_v5_test",
        action: "authorize",
        assuranceLevel: "A1",
      });
      await first.app.close();
      firstClosed = true;
      built = await buildApp({ config, logger: false });
      const verified = await built.app.inject({
        method: "POST",
        url: "/v5/siteverify",
        headers: browserHeaders(),
        payload: {
          secret: "oc_v5_test_secret_value",
          response: token,
          action: "authorize",
        },
      });
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({
        verified: true,
        decision: "allow",
        assuranceLevel: "A1",
        reasonCodes: ["LEGACY_WIDGET_TOKEN_COMPAT"],
      });
      const replay = await built.app.inject({
        method: "POST",
        url: "/v5/siteverify",
        headers: browserHeaders(),
        payload: {
          secret: "oc_v5_test_secret_value",
          response: token,
          action: "authorize",
        },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({
        verified: false,
        code: "TOKEN_REPLAYED",
      });
    } finally {
      if (!firstClosed) {
        await first.app.close();
      }
      await built?.app.close();
    }
  });

  it("restores the real embed and v4 verify path after a restart", async () => {
    const config = makeConfig({
      challengeThreshold: 0,
      observeThreshold: 0,
    });
    let first: Awaited<ReturnType<typeof buildApp>> | undefined;
    let second: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      first = await buildApp({ config, logger: false });
      const created = await createSession(first, edgeContext());
      const sessionId = created.json<{ sessionId: string }>().sessionId;
      await addBehavior(first, sessionId);
      const assessed = await first.app.inject({
        method: "POST",
        url: "/v5/assess",
        headers: browserHeaders(),
        payload: {
          sessionId,
          siteKey: "oc_v5_test",
          action: "authorize",
          requestContext: {
            path: "/authorize",
            method: "POST",
            protectedAction: true,
          },
        },
      });
      const challenge = assessed.json<{
        challenge: { challengeId: string; sessionId: string };
      }>().challenge;
      await first.app.close();
      first = undefined;

      second = await buildApp({ config, logger: false });
      const embed = await second.app.inject({
        method: "GET",
        url: `/embed?session=${challenge.sessionId}&apiVersion=4&launch=1`,
        headers: { origin: "https://app.test" },
      });
      expect(embed.statusCode).toBe(200);
      const state = second.challenges.getForAsset(challenge.challengeId);
      if (!state) throw new Error("Challenge was not restored through embed");
      const verified = await second.app.inject({
        method: "POST",
        url: `/v4/challenges/${challenge.challengeId}/verify`,
        headers: browserHeaders(undefined, undefined, "4"),
        payload: evidenceFor(state),
      });
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({
        verified: false,
        stepPassed: true,
      });
    } finally {
      await first?.app.close();
      await second?.app.close();
    }
  });

  it("shares one-time legacy token consumption across v4 and v5", async () => {
    const built = await buildApp({ config: makeConfig(), logger: false });
    try {
      const token = built.tokens.issue({
        siteKey: "oc_v5_test",
        action: "authorize",
        assuranceLevel: "A1",
      });
      const legacy = await built.app.inject({
        method: "POST",
        url: "/v4/siteverify",
        headers: browserHeaders(undefined, undefined, "4"),
        payload: {
          secret: "oc_v5_test_secret_value",
          response: token,
          action: "authorize",
        },
      });
      expect(legacy.statusCode).toBe(200);
      expect(legacy.json()).toMatchObject({ success: true });
      const replay = await built.app.inject({
        method: "POST",
        url: "/v5/siteverify",
        headers: browserHeaders(),
        payload: {
          secret: "oc_v5_test_secret_value",
          response: token,
          action: "authorize",
        },
      });
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({
        verified: false,
        code: "TOKEN_REPLAYED",
      });
    } finally {
      await built.app.close();
    }
  });

  it("creates a ban incident when post-challenge trust is too low", async () => {
    const built = await buildApp({
      config: makeConfig({
        challengeThreshold: 0,
        observeThreshold: 0,
        banTrustThreshold: 95,
      }),
      logger: false,
    });
    try {
      const edge = edgeContext({ webFetchShape: true, headless: true });
      const fingerprint = `fp_${randomBytes(18).toString("base64url")}`;
      const createPayload = JSON.stringify({
        siteKey: "oc_v5_test",
        action: "authorize",
        origin: "https://app.test",
        fingerprint: { compositeId: fingerprint, confidence: 0.2 },
        clientContext: {
          timezone: "Etc/Unknown",
          timezoneOffsetMinutes: 0,
          systemLanguage: "und",
          webdriver: true,
          cookiesEnabled: false,
        },
        edge,
      });
      const created = await built.app.inject({
        method: "POST",
        url: "/v5/sessions",
        headers: browserHeaders(edge, createPayload),
        payload: createPayload,
      });
      expect(created.statusCode).toBe(201);
      const sessionId = created.json<{ sessionId: string }>().sessionId;
      const assessed = await built.app.inject({
        method: "POST",
        url: "/v5/assess",
        headers: browserHeaders(),
        payload: {
          sessionId,
          siteKey: "oc_v5_test",
          action: "authorize",
          requestContext: {
            path: "/authorize",
            method: "POST",
            protectedAction: true,
            webFetchSuspect: true,
          },
        },
      });
      const challenge = assessed.json<{
        challenge: { challengeId: string };
      }>().challenge;
      const solved = await solveV5Challenge(built, challenge.challengeId, false);
      expect("decision" in solved && solved.decision).toBe("blocked");
      if (!("incident" in solved)) throw new Error("Incident missing");
      const clearanceEdge = edgeContext();
      const clearancePayload = JSON.stringify({
        siteKey: "oc_v5_test",
        action: "authorize",
        origin: "https://app.test",
        fingerprint: { compositeId: fingerprint, confidence: 0.8 },
        edge: clearanceEdge,
      });
      const clearance = await built.app.inject({
        method: "POST",
        url: "/v5/clearance/check",
        headers: {
          ...browserHeaders(clearanceEdge, clearancePayload),
          authorization: "Bearer oc_v5_test_secret_value",
        },
        payload: clearancePayload,
      });
      expect(clearance.statusCode).toBe(200);
      expect(clearance.json()).toMatchObject({
        decision: "blocked",
        incident: { id: solved.incident.id },
      });
      const appeal = await built.app.inject({
        method: "POST",
        url: "/v5/appeals",
        headers: browserHeaders(),
        payload: {
          incidentId: solved.incident.id,
          email: "owner@example.com",
          message: "This was a test false positive.",
        },
      });
      expect(appeal.statusCode).toBe(202);
      expect(appeal.json()).toMatchObject({ status: "received" });
    } finally {
      await built.app.close();
    }
  });
});
