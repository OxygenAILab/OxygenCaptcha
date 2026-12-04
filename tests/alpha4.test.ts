import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { RISK_STEPS } from "../src/challenge.js";
import { PlatformStore } from "../src/platform-store.js";
import {
  clientIp,
  maxRisk,
  riskBandFromScore,
  riskFromScore,
  RISK_BANDS,
  RISK_POLICY_VERSION,
  RiskTracker,
} from "../src/risk.js";
import { createSpeechWave, SPEECH_TEMPLATES, speechTakesValid } from "../src/speech.js";
import { verifyTurnstile } from "../src/turnstile.js";
import { MAX_DWELL_MS } from "../src/types.js";
import type {
  AppConfig,
  ChallengeEvidence,
  ChallengeState,
  ChallengeType,
  SiteConfig,
  V5Config,
} from "../src/types.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryFile(name: string): string {
  const directory = mkdtempSync(join(tmpdir(), "oxygenchallenge-alpha4-"));
  temporaryDirectories.push(directory);
  return join(directory, name);
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 8787,
    publicOrigin: "https://challenge.test",
    challengeTtlSeconds: 60,
    tokenTtlSeconds: 60,
    maxAttempts: 3,
    rateLimitMax: 1000,
    tokenSeed: randomBytes(32),
    platformDataFile: temporaryFile("platform.json"),
    sites: [
      {
        key: "site_test",
        secret: "site_test_secret_value",
        origins: ["https://app.test"],
        actions: ["submit"],
      },
    ],
    ...overrides,
  };
}

function syntheticTake(take: number, frames = 96, dimensions = 7): number[][] {
  return Array.from({ length: frames }, (_, frame) =>
    Array.from({ length: dimensions }, (_, band) => {
      const phrase = Math.sin(frame * (0.07 + band * 0.013) + take * 1.7 + band * 0.9);
      const jitter = ((((frame * 17 + band * 31 + take * 13) % 23) - 11) / 220);
      return Math.max(-8, Math.min(8, 0.5 + phrase * 0.24 + jitter));
    }),
  );
}

function syntheticTakes(takeOffset = 0): number[][][] {
  return [1 + takeOffset, 2 + takeOffset, 3 + takeOffset].map((take) => syntheticTake(take));
}

async function createChallenge(
  app: Awaited<ReturnType<typeof buildApp>>,
  type: ChallengeType,
  headers: Record<string, string> = { origin: "https://app.test" },
): Promise<{ challengeId: string; type: ChallengeType }> {
  const response = await app.app.inject({
    method: "POST",
    url: "/v1/challenges",
    headers,
    payload: { siteKey: "site_test", action: "submit", challengeType: type },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ challengeId: string; type: ChallengeType }>();
}

function stateFor(
  app: Awaited<ReturnType<typeof buildApp>>,
  challengeId: string,
): ChallengeState {
  const state = app.challenges.getForAsset(challengeId);
  expect(state).toBeDefined();
  if (!state) {
    throw new Error("challenge state missing");
  }
  return state;
}

function evidenceFor(state: ChallengeState): ChallengeEvidence {
  if (state.type === "human_check" && state.humanCheck) {
    return { answer: "human", dwellMs: state.humanCheck.minDwellMs };
  }
  if (state.type === "rotate_align" && state.rotateAlign) {
    return { angle: 0 };
  }
  if (state.type === "semantic_pick" && state.semanticPick) {
    return { answer: state.semanticPick.answer };
  }
  if (state.type === "hand_motion" && state.handMotion) {
    return {
      handGestures: state.handMotion.sequence.map((action) => ({
        action,
        durationMs: state.handMotion?.holdMs ?? 0,
      })),
    };
  }
  if (state.type === "speech_wave") {
    return { audioTakes: syntheticTakes() };
  }
  throw new Error(`no alpha.6 evidence helper for ${state.type}`);
}

describe("alpha.6 challenge verification", () => {
  it("verifies the three basic interaction challenges", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-empty-")),
    });
    try {
      for (const type of ["human_check", "rotate_align", "semantic_pick"] as const) {
        const created = await createChallenge(built, type);
        const state = stateFor(built, created.challengeId);
        const response = await built.app.inject({
          method: "POST",
          url: `/v1/challenges/${created.challengeId}/verify`,
          payload: evidenceFor(state),
        });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ verified: true, siteKey: "site_test" });
      }
    } finally {
      await built.app.close();
    }
  });

  it("rejects wrong human dwell and wrong hand motion", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-empty-")),
    });
    try {
      const human = await createChallenge(built, "human_check");
      const humanState = stateFor(built, human.challengeId);
      const tooFast = await built.app.inject({
        method: "POST",
        url: `/v1/challenges/${human.challengeId}/verify`,
        payload: { answer: "human", dwellMs: (humanState.humanCheck?.minDwellMs ?? 1) - 1 },
      });
      expect(tooFast.json()).toMatchObject({ verified: false, code: "INVALID_ANSWER" });

      const hand = await createChallenge(built, "hand_motion");
      const handState = stateFor(built, hand.challengeId);
      const wrong = await built.app.inject({
        method: "POST",
        url: `/v1/challenges/${hand.challengeId}/verify`,
        payload: {
          handGestures: [
            {
              action: handState.handMotion?.sequence[0] ?? "open",
              durationMs: (handState.handMotion?.holdMs ?? 1) - 1,
            },
          ],
        },
      });
      expect(wrong.json()).toMatchObject({ verified: false, code: "INVALID_GESTURE" });
    } finally {
      await built.app.close();
    }
  });

  it("accepts a human dwell for the full challenge lifetime", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-empty-")),
    });
    try {
      const human = await createChallenge(built, "human_check");
      const accepted = await built.app.inject({
        method: "POST",
        url: `/v1/challenges/${human.challengeId}/verify`,
        payload: { answer: "human", dwellMs: 120_000 },
      });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toMatchObject({ verified: true });

      const invalid = await createChallenge(built, "human_check");
      const rejected = await built.app.inject({
        method: "POST",
        url: `/v1/challenges/${invalid.challengeId}/verify`,
        payload: { answer: "human", dwellMs: MAX_DWELL_MS + 1 },
      });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json()).toMatchObject({
        verified: false,
        code: "INVALID_REQUEST",
        fields: ["dwellMs"],
      });
    } finally {
      await built.app.close();
    }
  });

  it("compares every requested speech target window", () => {
    for (const template of SPEECH_TEMPLATES) {
      const state = createSpeechWave(template);
      expect(state.focusWindows.map((window) => window.targetWord)).toEqual(
        template.targetWords,
      );
      expect(speechTakesValid(state, syntheticTakes())).toBe(true);
      const identical = syntheticTake(4);
      expect(speechTakesValid(state, [identical, identical, identical])).toBe(false);
    }
  });

  it("accepts a turnstile only through the configured verifier", async () => {
    const verifier = vi.fn(async () => ({ success: true, errorCodes: [] }));
    const built = await buildApp({
      config: makeConfig({
        turnstileSiteKey: "turnstile_site_key",
        turnstileSecretKey: "turnstile_secret",
      }),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-empty-")),
      turnstileVerifier: verifier,
    });
    try {
      const created = await createChallenge(built, "turnstile");
      const response = await built.app.inject({
        method: "POST",
        url: `/v1/challenges/${created.challengeId}/verify`,
        payload: { turnstileToken: "turnstile-token" },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ verified: true, siteKey: "site_test" });
      expect(verifier).toHaveBeenCalledOnce();
    } finally {
      await built.app.close();
    }
  });

  it("raises automatically detected risk and derives the larger step count", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-empty-")),
    });
    try {
      const response = await built.app.inject({
        method: "POST",
        url: "/v1/challenges",
        headers: {
          origin: "https://app.test",
          "user-agent": "Playwright/1.0",
        },
        payload: {
          siteKey: "site_test",
          action: "submit",
          risk: "low",
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{
        risk: string;
        totalSteps: number;
      }>();
      expect(body.risk).not.toBe("low");
      expect(body.totalSteps).toBeGreaterThanOrEqual(4);
    } finally {
      await built.app.close();
    }
  });
});

describe("alpha.6 risk helpers", () => {
  it("prefers Cloudflare client IP and only upgrades requested risk", () => {
    expect(
      clientIp({
        headers: {
          "cf-connecting-ip": "203.0.113.42",
          "x-forwarded-for": "198.51.100.7",
        },
        ip: "127.0.0.1",
      }),
    ).toBe("203.0.113.42");
    expect(riskBandFromScore(0)).toBe(1);
    expect(riskBandFromScore(11)).toBe(1);
    expect(riskBandFromScore(12)).toBe(2);
    expect(riskBandFromScore(25)).toBe(3);
    expect(riskBandFromScore(38)).toBe(4);
    expect(riskBandFromScore(50)).toBe(5);
    expect(riskBandFromScore(63)).toBe(6);
    expect(riskBandFromScore(75)).toBe(7);
    expect(riskBandFromScore(88)).toBe(8);
    expect(riskFromScore(24)).toBe("low");
    expect(riskFromScore(25)).toBe("medium");
    expect(riskFromScore(74)).toBe("high");
    expect(riskFromScore(75)).toBe("critical");
    expect(maxRisk("low", "critical")).toBe("critical");
    expect(maxRisk("high", "medium")).toBe("high");
  });

  it("keeps a coherent browser at one step and does not treat Electron as a bot", () => {
    const tracker = new RiskTracker();
    const headers = {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36",
      "accept-language": "zh-HK,zh;q=0.9,en;q=0.8",
      accept: "text/html",
      "sec-fetch-mode": "navigate",
      "sec-ch-ua": '"Chromium";v="141", "Google Chrome";v="141"',
      "sec-ch-ua-platform": '"Windows"',
      "sec-ch-ua-mobile": "?0",
      "cf-ipcountry": "HK",
    };
    const context = {
      timezone: "Asia/Hong_Kong",
      timezoneOffsetMinutes: -480,
      systemLanguage: "zh-HK",
      languages: ["zh-HK", "en"],
      selectedLanguage: "zh-HK",
      platform: "Win32",
      webdriver: false,
      cookiesEnabled: true,
      screen: { width: 1440, height: 900, pixelRatio: 1 },
    };
    const safe = tracker.assess(
      { headers, ip: "203.0.113.20" },
      true,
      undefined,
      context,
    );
    expect(safe).toMatchObject({
      level: "low",
      band: 1,
      recommendedSteps: 1,
      score: 0,
      policyVersion: RISK_POLICY_VERSION,
    });
    expect(RISK_BANDS).toHaveLength(8);

    const electron = tracker.assess(
      {
        headers: {
          ...headers,
          "user-agent": `${headers["user-agent"]} Electron/45.3.2`,
        },
        ip: "203.0.113.21",
      },
      true,
      undefined,
      context,
    );
    expect(electron.level).toBe("low");
    expect(electron.band).toBe(1);
    expect(electron.score).toBe(4);
    expect(electron.reasons).toContain("desktop-shell-runtime");

    const automated = tracker.assess(
      { headers, ip: "203.0.113.22" },
      true,
      undefined,
      { ...context, webdriver: true },
    );
    expect(automated.level).not.toBe("low");
    expect(automated.band).toBeGreaterThanOrEqual(5);
    expect(automated.reasons).toContain("webdriver-detected");

    const forcedCritical = tracker.assess(
      { headers, ip: "203.0.113.23" },
      true,
      "critical",
      context,
    );
    expect(forcedCritical.band).toBe(8);
    expect(forcedCritical.recommendedSteps).toBe(8);
  });

  it("detects automation and user-agent rotation without blocking normal browsers", () => {
    const tracker = new RiskTracker();
    const baseHeaders = {
      "accept-language": "zh-CN,zh;q=0.9",
      accept: "text/html",
      "sec-fetch-mode": "navigate",
      "sec-ch-ua": '"Chromium";v="140"',
      "cf-ipcountry": "HK",
    };
    const automated = tracker.assess(
      {
        headers: { ...baseHeaders, "user-agent": "Playwright/1.0" },
        ip: "203.0.113.10",
      },
      true,
      "low",
    );
    expect(automated.level).not.toBe("low");
    expect(automated.reasons).toContain("automation-user-agent");

    for (let index = 0; index < 4; index += 1) {
      tracker.assess(
        {
          headers: {
            ...baseHeaders,
            "user-agent": `Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/14${index}.0.0.0 Safari/537.36`,
          },
          ip: "203.0.113.11",
        },
        true,
      );
    }
    const rotated = tracker.assess(
      {
        headers: {
          ...baseHeaders,
          "user-agent": "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36",
        },
        ip: "203.0.113.11",
      },
      true,
    );
    expect(rotated.reasons).toContain("ip-user-agent-rotation");
  });
});

describe("alpha.8 Turnstile, platform persistence, docs, IP bypass, and legal pages", () => {
  it("advertises API version 1 and rejects incompatible callers", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-empty-")),
    });
    try {
      const meta = await built.app.inject({ method: "GET", url: "/v1/meta" });
      expect(meta.statusCode).toBe(200);
      expect(meta.headers["x-oxygen-challenge-api-version"]).toBe("1");
      expect(meta.json()).toMatchObject({
        apiVersion: "1",
        version: "v26.0.15",
        endpoints: { riskAssess: "/v4/risk/assess" },
      });

      const mismatch = await built.app.inject({
        method: "POST",
        url: "/v1/challenges",
        headers: {
          origin: "https://app.test",
          "x-oxygen-challenge-api-version": "3",
        },
        payload: { siteKey: "site_test", action: "submit" },
      });
      expect(mismatch.statusCode).toBe(400);
      expect(mismatch.json()).toEqual({ error: "API_VERSION_MISMATCH" });
    } finally {
      await built.app.close();
    }
  });

  it("requires vNext client context and exposes the v2 risk endpoint", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-v2-")),
    });
    try {
      const meta = await built.app.inject({ method: "GET", url: "/v2/meta" });
      expect(meta.statusCode).toBe(200);
      expect(meta.headers["x-oxygen-challenge-api-version"]).toBe("2");
      expect(meta.json()).toMatchObject({
        apiVersion: "2",
        endpoints: {
          challenge: "/v2/challenges",
          riskAssess: "/v2/risk/assess",
        },
        riskPolicy: {
          version: RISK_POLICY_VERSION,
          minSteps: 1,
          maxSteps: 8,
        },
      });

      const missing = await built.app.inject({
        method: "POST",
        url: "/v2/challenges",
        headers: { origin: "https://app.test" },
        payload: { siteKey: "site_test", action: "submit" },
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json()).toMatchObject({ error: "CLIENT_CONTEXT_REQUIRED" });

      const context = {
        timezone: "America/New_York",
        timezoneOffsetMinutes: 300,
        systemLanguage: "en-US",
        languages: ["en-US", "zh-CN"],
        selectedLanguage: "zh-CN",
        webdriver: true,
        screen: { width: 1440, height: 900, pixelRatio: 1 },
      };
      const created = await built.app.inject({
        method: "POST",
        url: "/v2/challenges",
        headers: {
          origin: "https://app.test",
          "cf-ipcountry": "US",
        },
        payload: {
          siteKey: "site_test",
          action: "submit",
          challengeType: "human_check",
          clientContext: context,
        },
      });
      expect(created.statusCode).toBe(200);
      expect(created.headers["x-oxygen-challenge-api-version"]).toBe("2");

      const assessed = await built.app.inject({
        method: "POST",
        url: "/v2/risk/assess",
        headers: {
          origin: "https://app.test",
          "cf-ipcountry": "US",
        },
        payload: {
          siteKey: "site_test",
          action: "submit",
          clientContext: context,
        },
      });
      expect(assessed.statusCode).toBe(200);
      expect(assessed.json()).toMatchObject({
        apiVersion: "2",
        policyVersion: RISK_POLICY_VERSION,
        band: expect.any(Number),
        recommendedSteps: expect.any(Number),
        signals: {
          automation: expect.any(Number),
          environment: expect.any(Number),
          reputation: expect.any(Number),
          embedding: expect.any(Number),
        },
        context: {
          timezone: "America/New_York",
          systemLanguage: "en-US",
          selectedLanguage: "zh-CN",
        },
      });
      expect(["high", "critical"]).toContain(assessed.json<{ risk: string }>().risk);
      expect(assessed.json<{ reasons: string[] }>().reasons).toContain(
        "webdriver-detected",
      );
    } finally {
      await built.app.close();
    }
  });

  it("keeps v2 challenge asset URLs on the v2 API surface", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-v2-assets-")),
    });
    try {
      const context = {
        timezone: "Asia/Hong_Kong",
        timezoneOffsetMinutes: -480,
        systemLanguage: "zh-HK",
        languages: ["zh-HK", "zh-CN", "en"],
        selectedLanguage: "zh-CN",
        screen: { width: 1440, height: 900, pixelRatio: 2 },
      };
      const created = await built.app.inject({
        method: "POST",
        url: "/v2/challenges",
        headers: { origin: "https://app.test" },
        payload: {
          siteKey: "site_test",
          action: "submit",
          challengeType: "grid_select",
          clientContext: context,
        },
      });
      expect(created.statusCode).toBe(200);
      const challenge = created.json<{
        challengeId: string;
        targetUrl: string;
        tileUrls: string[];
      }>();
      expect(challenge.targetUrl).toContain(
        `/v2/challenges/${challenge.challengeId}/target.svg`,
      );
      expect(challenge.tileUrls).toHaveLength(9);
      for (const tileUrl of challenge.tileUrls) {
        expect(tileUrl).toContain(
          `/v2/challenges/${challenge.challengeId}/tile/`,
        );
      }

      const targetPath = new URL(challenge.targetUrl).pathname;
      const target = await built.app.inject({
        method: "GET",
        url: targetPath,
      });
      expect(target.statusCode).toBe(200);
      expect(target.headers["content-type"]).toContain("image/svg+xml");

      const tilePath = new URL(challenge.tileUrls[0] ?? "").pathname;
      const tile = await built.app.inject({ method: "GET", url: tilePath });
      expect(tile.statusCode).toBe(200);
      expect(tile.headers["content-type"]).toContain("image/svg+xml");
    } finally {
      await built.app.close();
    }
  });

  it("continues an existing v2 session without requiring clientContext again", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-v2-session-")),
    });
    try {
      const context = {
        timezone: "Asia/Hong_Kong",
        timezoneOffsetMinutes: -480,
        systemLanguage: "zh-HK",
        languages: ["zh-HK", "en"],
        selectedLanguage: "zh-CN",
        screen: { width: 1440, height: 900, pixelRatio: 1 },
      };
      const created = await built.app.inject({
        method: "POST",
        url: "/v2/challenges",
        headers: { origin: "https://app.test" },
        payload: {
          siteKey: "site_test",
          action: "submit",
          risk: "critical",
          steps: 2,
          accessible: true,
          accessibilityNeeds: ["vision", "motor", "hearing", "speech"],
          clientContext: context,
        },
      });
      expect(created.statusCode).toBe(200);
      const first = created.json<{ challengeId: string; totalSteps: number }>();
      expect(first.totalSteps).toBe(RISK_STEPS.critical);
      const firstState = stateFor(built, first.challengeId);
      const verified = await built.app.inject({
        method: "POST",
        url: `/v2/challenges/${first.challengeId}/verify`,
        headers: { origin: "https://app.test" },
        payload: evidenceFor(firstState),
      });
      expect(verified.statusCode).toBe(200);
      const step = verified.json<{ stepPassed: boolean; nextEmbedUrl: string }>();
      expect(step.stepPassed).toBe(true);
      expect(step.nextEmbedUrl).toContain("apiVersion=2");
      expect(step.nextEmbedUrl).not.toContain("clientContext=");

      const nextUrl = new URL(step.nextEmbedUrl);
      const nextEmbed = await built.app.inject({
        method: "GET",
        url: `${nextUrl.pathname}${nextUrl.search}`,
      });
      expect(nextEmbed.statusCode).toBe(200);
      expect(nextEmbed.body).toContain('data-api-version="2"');
    } finally {
      await built.app.close();
    }
  });

  it("requires and applies v4 embed background context", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-v4-theme-")),
    });
    try {
      const meta = await built.app.inject({ method: "GET", url: "/v4/meta" });
      expect(meta.statusCode).toBe(200);
      expect(meta.json()).toMatchObject({
        apiVersion: "4",
        supportedApiVersions: ["1", "2", "4"],
        endpoints: {
          challenge: "/v4/challenges",
          riskAssess: "/v4/risk/assess",
        },
        riskPolicy: {
          version: RISK_POLICY_VERSION,
          minSteps: 1,
          maxSteps: 8,
        },
        clientContext: {
          version: "4",
          requiredFor: ["/v4/challenges", "/v4/risk/assess"],
        },
      });

      const baseContext = {
        timezone: "Asia/Hong_Kong",
        timezoneOffsetMinutes: -480,
        systemLanguage: "zh-HK",
        languages: ["zh-HK", "en"],
        selectedLanguage: "zh-CN",
      };
      const missingEmbed = await built.app.inject({
        method: "POST",
        url: "/v4/challenges",
        headers: { origin: "https://app.test" },
        payload: {
          siteKey: "site_test",
          action: "submit",
          challengeType: "human_check",
          clientContext: baseContext,
        },
      });
      expect(missingEmbed.statusCode).toBe(400);
      expect(missingEmbed.json()).toMatchObject({
        error: "EMBED_CONTEXT_REQUIRED",
        requiredFields: ["clientContext.embed.backgroundColor"],
      });

      const context = {
        ...baseContext,
        embed: {
          backgroundColor: "rgb(17, 34, 51)",
          width: 420,
          height: 96,
          borderRadius: 8,
          placement: "inline",
        },
      };
      const created = await built.app.inject({
        method: "POST",
        url: "/v4/challenges",
        headers: { origin: "https://app.test" },
        payload: {
          siteKey: "site_test",
          action: "submit",
          challengeType: "human_check",
          clientContext: context,
        },
      });
      expect(created.statusCode).toBe(200);
      expect(created.json()).toMatchObject({
        apiVersion: "4",
        type: "human_check",
        theme: {
          mode: "dark",
          backgroundColor: "#112233",
        },
      });

      const assessed = await built.app.inject({
        method: "POST",
        url: "/v4/risk/assess",
        headers: { origin: "https://app.test" },
        payload: {
          siteKey: "site_test",
          action: "submit",
          clientContext: context,
        },
      });
      expect(assessed.statusCode).toBe(200);
      expect(assessed.json()).toMatchObject({
        apiVersion: "4",
        policyVersion: RISK_POLICY_VERSION,
        recommendedSteps: expect.any(Number),
        theme: { mode: "dark", backgroundColor: "#112233" },
      });

      const embedded = await built.app.inject({
        method: "GET",
        url:
          "/embed?sitekey=site_test&action=submit" +
          "&parentOrigin=https%3A%2F%2Fapp.test" +
          `&apiVersion=4&challengeType=human_check&launch=1&clientContext=${encodeURIComponent(
            JSON.stringify(context),
          )}`,
      });
      expect(embedded.statusCode).toBe(200);
      expect(embedded.body).toContain('data-api-version="4"');
      expect(embedded.body).toContain("--oc-embed-bg:#112233");
      expect(embedded.body).toContain("background-color:#112233");
      expect(embedded.body).toContain("--oc-embed-radius:8px");
    } finally {
      await built.app.close();
    }
  });

  it("builds multi-step accessible sessions from selected sensory needs", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-a11y-")),
    });
    try {
      const response = await built.app.inject({
        method: "POST",
        url: "/v1/challenges",
        headers: { origin: "https://app.test" },
        payload: {
          siteKey: "site_test",
          action: "submit",
          accessible: true,
          accessibilityNeeds: ["vision", "speech"],
          risk: "high",
        },
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<{
        type: ChallengeType;
        totalSteps: number;
      }>();
      expect(body.totalSteps).toBe(RISK_STEPS.high);
      expect([
        "human_check",
        "turnstile",
        "semantic_pick",
        "speech_wave",
        "audio_sequence",
      ]).toContain(body.type);

      const allNeeds = await built.app.inject({
        method: "POST",
        url: "/v1/challenges",
        headers: { origin: "https://app.test" },
        payload: {
          siteKey: "site_test",
          action: "submit",
          accessible: true,
          accessibilityNeeds: ["vision", "motor", "hearing", "speech", "cognitive", "media"],
        },
      });
      expect(allNeeds.statusCode).toBe(400);
    } finally {
      await built.app.close();
    }
  });

  it("verifies Turnstile responses and fails closed on network errors", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockRejectedValueOnce(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(verifyTurnstile("secret", "good", "203.0.113.1")).resolves.toEqual({
      success: true,
      errorCodes: [],
    });
    await expect(verifyTurnstile("secret", "bad")).resolves.toEqual({
      success: false,
      errorCodes: ["invalid-input-response"],
    });
    await expect(verifyTurnstile("secret", "offline")).resolves.toEqual({
      success: false,
      errorCodes: ["verification-unavailable"],
    });
  });

  it("encrypts, rotates, and archives application secrets", async () => {
    const file = temporaryFile("apps.json");
    const key = randomBytes(32);
    const sites: SiteConfig[] = [];
    const store = new PlatformStore(file, key, sites);
    await store.load();
    const created = await store.create(
      { sub: "user-1", name: "Test User" },
      { name: "Example", origins: ["https://app.test"], actions: ["submit"] },
    );
    expect(created.secret).toMatch(/^oc_sec_/);
    expect(sites.find((site) => site.key === created.siteKey)?.secret).toBe(created.secret);
    expect(readFileSync(file, "utf8")).not.toContain(created.secret);
    expect(store.list("user-1")).toHaveLength(1);
    expect(store.list("user-1")[0]).not.toHaveProperty("secret");

    const reloadedSites: SiteConfig[] = [];
    const reloaded = new PlatformStore(file, key, reloadedSites);
    await reloaded.load();
    expect(reloadedSites.find((site) => site.key === created.siteKey)?.secret).toBe(created.secret);

    const rotated = await reloaded.rotate("user-1", created.id);
    expect(rotated?.secret).toMatch(/^oc_sec_/);
    expect(rotated?.secret).not.toBe(created.secret);
    expect(reloadedSites.find((site) => site.key === created.siteKey)?.secret).toBe(
      rotated?.secret,
    );

    await expect(reloaded.archive("user-1", created.id)).resolves.toBe(true);
    expect(reloadedSites.some((site) => site.key === created.siteKey)).toBe(false);
  });

  it("guards the open platform with OIDC session and CSRF checks", async () => {
    const v5: V5Config = {
      databaseFile: temporaryFile("v5.sqlite"),
      publicOrigin: "https://challenge.test",
      policyVersion: "v5.3-test",
      sessionTtlSeconds: 300,
      auditRetentionDays: 30,
      clearanceTtlSeconds: 120,
      clearanceSecret: randomBytes(32),
      edgeMaxSkewSeconds: 30,
      edgeKeys: {},
      edgeRequired: false,
      shieldRequired: false,
      banEnabled: false,
      banLadderSeconds: [60],
      testMode: false,
      observeThreshold: 20,
      challengeThreshold: 40,
      allowTrustThreshold: 55,
      banTrustThreshold: 25,
      minChallengeSteps: 3,
      maxChallengeSteps: 8,
      rolloutDefault: "shadow",
      rolloutBySite: {},
    };
    const config = makeConfig({
      oxygenAccountIssuer: "https://account.test",
      oxygenAccountClientId: "client-id",
      oxygenAccountClientSecret: "client-secret",
      platformDataKey: randomBytes(32),
      v5,
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: "https://account.test/authorize",
            token_endpoint: "https://account.test/token",
            userinfo_endpoint: "https://account.test/userinfo",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://account.test/token") {
        return new Response(JSON.stringify({ access_token: "access-token" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://account.test/userinfo") {
        return new Response(
          JSON.stringify({
            sub: "user-1",
            name: "Test User",
            email: "user@example.com",
            picture: "https://account.test/avatar.png",
            account_type: "user",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const built = await buildApp({
      config,
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-empty-")),
    });
    try {
      const login = await built.app.inject({
        method: "GET",
        url: "/auth/login",
      });
      expect(login.statusCode).toBe(302);
      const authorization = new URL(login.headers.location as string);
      const state = authorization.searchParams.get("state");
      expect(state).toBeTruthy();
      expect(authorization.searchParams.get("api_version")).toBe("2");

      const callback = await built.app.inject({
        method: "GET",
        url: `/auth/callback?code=test-code&state=${encodeURIComponent(state ?? "")}`,
      });
      expect(callback.statusCode).toBe(302);
      const setCookie = callback.headers["set-cookie"];
      const cookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
      expect(cookie).toContain("oc_platform_session=");

      const session = await built.app.inject({
        method: "GET",
        url: "/api/platform/session",
        headers: { cookie: cookie ?? "" },
      });
      expect(session.statusCode).toBe(200);
      const sessionBody = session.json<{ authenticated: boolean; csrf: string }>();
      expect(sessionBody.authenticated).toBe(true);
      expect(session.json()).toMatchObject({
        user: {
          picture: "https://account.test/avatar.png",
        },
      });

      const missingCsrf = await built.app.inject({
        method: "POST",
        url: "/api/platform/apps",
        headers: { cookie: cookie ?? "" },
        payload: {
          name: "Example",
          origins: ["https://app.test"],
          actions: ["submit"],
        },
      });
      expect(missingCsrf.statusCode).toBe(403);

      const created = await built.app.inject({
        method: "POST",
        url: "/api/platform/apps",
        headers: {
          cookie: cookie ?? "",
          "x-csrf-token": sessionBody.csrf,
        },
        payload: {
          name: "Example",
          origins: ["https://app.test"],
          actions: ["submit"],
        },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({
        name: "Example",
        origins: ["https://app.test"],
        active: true,
      });
      expect(created.json<{ secret: string }>().secret).toMatch(/^oc_sec_/);

      const appId = created.json<{ id: string }>().id;
      const rollout = await built.app.inject({
        method: "GET",
        url: `/api/platform/apps/${appId}/rollout`,
        headers: { cookie: cookie ?? "" },
      });
      expect(rollout.statusCode).toBe(200);
      expect(rollout.json()).toMatchObject({
        apiVersion: "5.3",
        mode: "shadow",
        source: "environment",
      });

      const rolloutUpdate = await built.app.inject({
        method: "PUT",
        url: `/api/platform/apps/${appId}/rollout`,
        headers: {
          cookie: cookie ?? "",
          "x-csrf-token": sessionBody.csrf,
        },
        payload: {
          mode: "challenge",
          ttlSeconds: 600,
          reason: "platform rollout test",
        },
      });
      expect(rolloutUpdate.statusCode).toBe(200);
      expect(rolloutUpdate.json()).toMatchObject({
        mode: "challenge",
        source: "override",
      });

      const rolloutReset = await built.app.inject({
        method: "DELETE",
        url: `/api/platform/apps/${appId}/rollout`,
        headers: {
          cookie: cookie ?? "",
          "x-csrf-token": sessionBody.csrf,
        },
        payload: { reason: "platform rollout reset" },
      });
      expect(rolloutReset.statusCode).toBe(200);
      expect(rolloutReset.json()).toMatchObject({
        mode: "shadow",
        source: "environment",
      });

      const bypass = await built.app.inject({
        method: "POST",
        url: `/api/platform/apps/${appId}/bypass`,
        headers: {
          cookie: cookie ?? "",
          "x-csrf-token": sessionBody.csrf,
        },
        payload: {
          ip: "203.0.113.10",
          durationMinutes: 179,
        },
      });
      expect(bypass.statusCode).toBe(200);
      expect(bypass.json()).toMatchObject({
        ipBypasses: [{ ip: "203.0.113.10" }],
      });

      const tooLong = await built.app.inject({
        method: "POST",
        url: `/api/platform/apps/${appId}/bypass`,
        headers: {
          cookie: cookie ?? "",
          "x-csrf-token": sessionBody.csrf,
        },
        payload: {
          ip: "203.0.113.11",
          durationMinutes: 180,
        },
      });
      expect(tooLong.statusCode).toBe(400);

      const currentIp = await built.app.inject({
        method: "GET",
        url: "/api/platform/ip",
        headers: {
          cookie: cookie ?? "",
          "cf-connecting-ip": "198.51.100.8",
        },
      });
      expect(currentIp.statusCode).toBe(200);
      expect(currentIp.json()).toEqual({ ip: "198.51.100.8" });
    } finally {
      await built.app.close();
    }
  });

  it("expires development IP bypass rules and serves real documentation pages", async () => {
    const file = temporaryFile("bypass-apps.json");
    const key = randomBytes(32);
    const sites: SiteConfig[] = [];
    const store = new PlatformStore(file, key, sites);
    await store.load();
    const created = await store.create(
      { sub: "user-1", name: "Test User" },
      { name: "Bypass App", origins: ["https://app.test"], actions: ["submit"] },
    );

    await expect(store.setIpBypass("user-1", created.id, "bad-ip", 60)).resolves.toBeUndefined();
    await expect(
      store.setIpBypass("user-1", created.id, "203.0.113.10", 180),
    ).resolves.toBeUndefined();
    await expect(
      store.setIpBypass("user-1", created.id, "203.0.113.10", 179),
    ).resolves.toMatchObject({
      ipBypasses: [{ ip: "203.0.113.10" }],
    });
    expect(store.activeIpBypass(created.siteKey, "203.0.113.10")).toBeTruthy();
    expect(store.activeIpBypass(created.siteKey, "203.0.113.11")).toBeUndefined();
    expect(
      store.activeIpBypass(
        created.siteKey,
        "203.0.113.10",
        Date.now() + 180 * 60_000,
      ),
    ).toBeUndefined();
    await expect(
      store.clearIpBypass("user-1", created.id, "203.0.113.10"),
    ).resolves.toMatchObject({ ipBypasses: [] });

    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-docs-")),
    });
    try {
      for (const path of ["/docs", "/docs/embed", "/docs/integration", "/docs/platform"]) {
        const response = await built.app.inject({ method: "GET", url: path });
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain("OxygenChallenge");
        expect(response.body).toContain('class="doc-hero"');
        expect(response.body).toContain("docs-language-banner");
      }
      const openapi = await built.app.inject({ method: "GET", url: "/openapi.yaml" });
      expect(openapi.statusCode).toBe(200);
      expect(openapi.body).toContain("version: 26.0.9");
    } finally {
      await built.app.close();
    }
  });

  it("auto-completes a development IP through the existing Challenge API shape", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-bypass-")),
    });
    try {
      const createdApp = await built.platformStore.create(
        { sub: "user-1", name: "Test User" },
        { name: "Bypass App", origins: ["https://app.test"], actions: ["submit"] },
      );
      await built.platformStore.setIpBypass(
        "user-1",
        createdApp.id,
        "203.0.113.10",
        60,
      );
      const headers = {
        origin: "https://app.test",
        "cf-connecting-ip": "203.0.113.10",
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36",
      };
      const response = await built.app.inject({
        method: "POST",
        url: "/v1/challenges",
        headers,
        payload: {
          siteKey: createdApp.siteKey,
          action: "submit",
          risk: "critical",
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        type: "human_check",
        totalSteps: 1,
        minDwellMs: 0,
      });
      expect(response.json()).not.toHaveProperty("bypass");

      const verified = await built.app.inject({
        method: "POST",
        url: `/v1/challenges/${response.json<{ challengeId: string }>().challengeId}/verify`,
        payload: { answer: "human", dwellMs: 0 },
      });
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({
        verified: true,
        action: "submit",
        siteKey: createdApp.siteKey,
      });
      expect(verified.json<{ token: string }>().token).toContain(".");

      const embedded = await built.app.inject({
        method: "GET",
        url: `/embed?sitekey=${encodeURIComponent(createdApp.siteKey)}&action=submit&parentOrigin=${encodeURIComponent("https://app.test")}&launch=1`,
        headers,
      });
      expect(embedded.statusCode).toBe(200);
      expect(embedded.body).toContain('data-bypass="1"');
      expect(embedded.body).toContain('data-challenge-type="human_check"');
    } finally {
      await built.app.close();
    }
  });

  it("serves refined bilingual legal documents with working section anchors", async () => {
    const built = await buildApp({
      config: makeConfig(),
      logger: false,
      publicDir: mkdtempSync(join(tmpdir(), "oxygenchallenge-legal-")),
    });
    try {
      for (const [path, lastSection] of [
        ["/privacy-policy", 12],
        ["/user-agreement", 16],
      ] as const) {
        const response = await built.app.inject({ method: "GET", url: path });
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain('id="legal-language-priority"');
        expect(response.body).toContain("authoritative legal text");
        expect(response.body).toContain(`id="section-${lastSection}"`);
        expect(response.body).toContain("contact@oxygenai.top");
        expect(response.body).not.toContain("support@oxygenai.top");
      }
    } finally {
      await built.app.close();
    }
  });
});
