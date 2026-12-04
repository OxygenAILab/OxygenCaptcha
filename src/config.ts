import { randomBytes } from "node:crypto";
import { z } from "zod";
import type {
  AppConfig,
  ChallengeType,
  SiteConfig,
  V5Config,
  V5EdgeKey,
  V5RolloutMode,
} from "./types.js";

const siteSchema = z.object({
  key: z.string().min(4),
  secret: z.string().min(12),
  origins: z.array(z.string()).min(1),
  actions: z.array(z.string().min(1)).min(1),
});

const sitesSchema = z.array(siteSchema).min(1);

function integerFromEnv(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value === "") {
    return fallback;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Environment integer must be between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function parseSites(value: string | undefined, nodeEnv: AppConfig["nodeEnv"]): SiteConfig[] {
  if (!value) {
    if (nodeEnv === "production") {
      throw new Error("OXY_SITES_JSON is required in production");
    }

    return [
      {
        key: "oc_dev_public",
        secret: "oc_dev_secret_change_me",
        origins: ["*"],
        actions: ["submit"],
      },
      {
        key: "oc_public_demo",
        secret: "oc_dev_secret_change_me",
        origins: ["*"],
        actions: ["submit"],
      },
    ];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("OXY_SITES_JSON must be valid JSON");
  }

  const result = sitesSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid OXY_SITES_JSON: ${result.error.message}`);
  }

  return result.data;
}

function parseSeed(value: string | undefined): Buffer | undefined {
  if (!value) {
    return undefined;
  }

  const seed = Buffer.from(value, "base64");
  if (seed.length !== 32) {
    throw new Error("OXY_TOKEN_SEED_BASE64 must decode to exactly 32 bytes");
  }
  return seed;
}

function parseDataKey(value: string | undefined): Buffer | undefined {
  if (!value) {
    return undefined;
  }
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error("OXY_PLATFORM_DATA_KEY_BASE64 must decode to exactly 32 bytes");
  }
  return key;
}

function booleanFromEnv(value: string | undefined, fallback = false): boolean {
  if (value === undefined || value === "") {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }
  throw new Error(`Invalid boolean value: ${value}`);
}

function parseV5EdgeKeys(value: string | undefined): Record<string, V5EdgeKey> {
  if (!value?.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("OXY_V5_EDGE_KEYS_JSON must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OXY_V5_EDGE_KEYS_JSON must be an object keyed by keyId");
  }
  const keys: Record<string, V5EdgeKey> = {};
  for (const [keyId, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Invalid v5 edge key entry: ${keyId}`);
    }
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.nodeId !== "string" || typeof candidate.publicKey !== "string") {
      throw new Error(`Invalid v5 edge key nodeId/publicKey: ${keyId}`);
    }
    if (
      candidate.status !== undefined &&
      candidate.status !== "active" &&
      candidate.status !== "retired"
    ) {
      throw new Error(`Invalid v5 edge key status: ${keyId}`);
    }
    for (const dateField of ["notBefore", "notAfter"] as const) {
      if (
        candidate[dateField] !== undefined &&
        (typeof candidate[dateField] !== "string" ||
          !Number.isFinite(Date.parse(candidate[dateField])))
      ) {
        throw new Error(`Invalid v5 edge key ${dateField}: ${keyId}`);
      }
    }
    keys[keyId] = {
      nodeId: candidate.nodeId,
      publicKey: candidate.publicKey,
      status: candidate.status ?? "active",
      ...(typeof candidate.notBefore === "string"
        ? { notBefore: candidate.notBefore }
        : {}),
      ...(typeof candidate.notAfter === "string"
        ? { notAfter: candidate.notAfter }
        : {}),
    };
  }
  return keys;
}

const DEFAULT_V5_BAN_LADDER = [
  1_800,
  3_600,
  21_600,
  43_200,
  86_400,
  259_200,
  604_800,
  2_592_000,
  7_776_000,
  15_638_400,
  31_536_000,
  315_360_000,
];

const V5_ROLLOUT_MODES: V5RolloutMode[] = [
  "off",
  "shadow",
  "challenge",
  "enforce",
];

function parseRolloutMode(
  value: string | undefined,
  fallback: V5RolloutMode,
): V5RolloutMode {
  if (!value?.trim()) {
    return fallback;
  }
  if (!V5_ROLLOUT_MODES.includes(value.trim() as V5RolloutMode)) {
    throw new Error(
      `V5 rollout mode must be one of ${V5_ROLLOUT_MODES.join(", ")}`,
    );
  }
  return value.trim() as V5RolloutMode;
}

function parseRolloutBySite(
  value: string | undefined,
): Record<string, V5RolloutMode> {
  if (!value?.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("OXY_V5_ROLLOUT_JSON must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("OXY_V5_ROLLOUT_JSON must be an object keyed by siteKey");
  }
  const rollout: Record<string, V5RolloutMode> = {};
  for (const [siteKey, mode] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    if (
      typeof mode !== "string" ||
      !V5_ROLLOUT_MODES.includes(mode as V5RolloutMode)
    ) {
      throw new Error(`Invalid v5 rollout mode for site ${siteKey}`);
    }
    rollout[siteKey] = mode as V5RolloutMode;
  }
  return rollout;
}

function parseBanLadder(value: string | undefined): number[] {
  if (!value?.trim()) {
    return DEFAULT_V5_BAN_LADDER;
  }
  const parsed = value
    .split(",")
    .map((entry) => Number.parseInt(entry.trim(), 10))
    .filter((entry) => Number.isInteger(entry) && entry > 0);
  if (parsed.length === 0) {
    throw new Error("OXY_V5_BAN_LADDER_SECONDS must contain positive integers");
  }
  return parsed;
}

const V5_CHALLENGE_TYPES: ChallengeType[] = [
  "inverse_occlusion",
  "grid_select",
  "motion_drag",
  "audio_sequence",
  "calculation",
  "key_pointer",
  "pattern_memory",
  "count_flash",
  "market_trade",
  "human_check",
  "rotate_align",
  "semantic_pick",
  "turnstile",
  "hand_motion",
  "speech_wave",
];

function parseTestChallengeTypes(value: string | undefined): ChallengeType[] | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const types = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry): entry is ChallengeType =>
      V5_CHALLENGE_TYPES.includes(entry as ChallengeType),
    );
  return types.length > 0 ? types : undefined;
}

function v5Config(
  env: NodeJS.ProcessEnv,
  nodeEnv: AppConfig["nodeEnv"],
  publicOrigin: string,
  platformDataFile: string,
  sites: SiteConfig[],
): V5Config | undefined {
  if (!booleanFromEnv(env.OXY_V5_ENABLED)) {
    return undefined;
  }
  const clearanceSecretValue = env.OXY_V5_CLEARANCE_SECRET;
  if (nodeEnv === "production" && !clearanceSecretValue) {
    throw new Error("OXY_V5_CLEARANCE_SECRET is required when v5 is enabled in production");
  }
  const clearanceSecret = clearanceSecretValue?.trim()
    ? Buffer.from(clearanceSecretValue, "utf8")
    : randomBytes(32);
  if (clearanceSecret.length < 32) {
    throw new Error("OXY_V5_CLEARANCE_SECRET must be at least 32 bytes");
  }
  const testChallengeTypes = parseTestChallengeTypes(
    env.OXY_V5_TEST_CHALLENGE_TYPES,
  );
  const edgeKeys = parseV5EdgeKeys(env.OXY_V5_EDGE_KEYS_JSON);
  const edgeRequired = booleanFromEnv(env.OXY_V5_EDGE_REQUIRED);
  const shieldRequired = booleanFromEnv(env.OXY_V5_SHIELD_REQUIRED);
  if (shieldRequired && !edgeRequired) {
    throw new Error("OXY_V5_SHIELD_REQUIRED requires OXY_V5_EDGE_REQUIRED=true");
  }
  if (shieldRequired && Object.keys(edgeKeys).length === 0) {
    throw new Error("OXY_V5_SHIELD_REQUIRED requires at least one registered edge key");
  }
  const rolloutDefault = parseRolloutMode(
    env.OXY_V5_ROLLOUT_MODE,
    nodeEnv === "production" ? "shadow" : "enforce",
  );
  const rolloutBySite = parseRolloutBySite(env.OXY_V5_ROLLOUT_JSON);
  const knownSites = new Set(sites.map((site) => site.key));
  for (const siteKey of Object.keys(rolloutBySite)) {
    if (!knownSites.has(siteKey)) {
      throw new Error(`OXY_V5_ROLLOUT_JSON contains unknown site key: ${siteKey}`);
    }
  }
  const minChallengeSteps = integerFromEnv(
    env.OXY_V5_MIN_CHALLENGE_STEPS,
    3,
    3,
    8,
  );
  const maxChallengeSteps = integerFromEnv(
    env.OXY_V5_MAX_CHALLENGE_STEPS,
    8,
    3,
    8,
  );
  if (minChallengeSteps > maxChallengeSteps) {
    throw new Error(
      "OXY_V5_MIN_CHALLENGE_STEPS cannot exceed OXY_V5_MAX_CHALLENGE_STEPS",
    );
  }
  return {
    databaseFile:
      env.OXY_V5_DATABASE_FILE?.trim() ||
      platformDataFile.replace(/platform\.json$/i, "v5.sqlite"),
    publicOrigin: (env.OXY_V5_PUBLIC_ORIGIN?.trim() || publicOrigin).replace(/\/$/, ""),
    policyVersion: env.OXY_V5_POLICY_VERSION?.trim() || "2026-12-04.3",
    sessionTtlSeconds: integerFromEnv(
      env.OXY_V5_SESSION_TTL_SECONDS,
      900,
      60,
      3600,
    ),
    auditRetentionDays: integerFromEnv(
      env.OXY_V5_AUDIT_RETENTION_DAYS,
      30,
      1,
      365,
    ),
    clearanceTtlSeconds: integerFromEnv(
      env.OXY_V5_CLEARANCE_TTL_SECONDS,
      600,
      30,
      3600,
    ),
    clearanceSecret,
    edgeMaxSkewSeconds: integerFromEnv(
      env.OXY_V5_EDGE_MAX_SKEW_SECONDS,
      30,
      5,
      300,
    ),
    edgeKeys,
    edgeRequired,
    shieldRequired,
    banEnabled: booleanFromEnv(env.OXY_V5_BAN_ENABLED),
    banLadderSeconds: parseBanLadder(env.OXY_V5_BAN_LADDER_SECONDS),
    testMode: booleanFromEnv(env.OXY_V5_TEST_MODE),
    observeThreshold: integerFromEnv(env.OXY_V5_OBSERVE_THRESHOLD, 20, 0, 100),
    challengeThreshold: integerFromEnv(
      env.OXY_V5_CHALLENGE_THRESHOLD,
      40,
      0,
      100,
    ),
    allowTrustThreshold: integerFromEnv(
      env.OXY_V5_ALLOW_TRUST_THRESHOLD,
      70,
      0,
      100,
    ),
    banTrustThreshold: integerFromEnv(
      env.OXY_V5_BAN_TRUST_THRESHOLD,
      25,
      0,
      100,
    ),
    minChallengeSteps,
    maxChallengeSteps,
    rolloutDefault,
    rolloutBySite,
    ...(testChallengeTypes ? { testChallengeTypes } : {}),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawNodeEnv = env.NODE_ENV ?? "development";
  const nodeEnv =
    rawNodeEnv === "production" || rawNodeEnv === "test" ? rawNodeEnv : "development";
  const seed = parseSeed(env.OXY_TOKEN_SEED_BASE64);
  const platformDataKey = parseDataKey(env.OXY_PLATFORM_DATA_KEY_BASE64);
  if (nodeEnv === "production" && !seed) {
    throw new Error("OXY_TOKEN_SEED_BASE64 is required in production");
  }

  const publicOrigin = (env.PUBLIC_ORIGIN ?? "http://127.0.0.1:8787").replace(/\/$/, "");
  const platformDataFile =
    env.OXY_PLATFORM_DATA_FILE ??
    (nodeEnv === "production"
      ? "/opt/oxygenchallenge/data/platform.json"
      : ".data/platform.json");
  const sites = parseSites(env.OXY_SITES_JSON, nodeEnv);
  const v5 = v5Config(env, nodeEnv, publicOrigin, platformDataFile, sites);
  return {
    nodeEnv,
    host: env.HOST ?? "127.0.0.1",
    port: integerFromEnv(env.PORT, 8787, 1, 65_535),
    publicOrigin,
    challengeTtlSeconds: integerFromEnv(env.CHALLENGE_TTL_SECONDS, 300, 30, 900),
    tokenTtlSeconds: integerFromEnv(env.TOKEN_TTL_SECONDS, 120, 30, 300),
    maxAttempts: integerFromEnv(env.MAX_ATTEMPTS, 3, 1, 5),
    rateLimitMax: integerFromEnv(env.RATE_LIMIT_MAX, 120, 10, 10_000),
    sites,
    ...(seed ? { tokenSeed: seed } : nodeEnv === "development" ? { tokenSeed: randomBytes(32) } : {}),
    ...(env.TURNSTILE_SITE_KEY ? { turnstileSiteKey: env.TURNSTILE_SITE_KEY } : {}),
    ...(env.TURNSTILE_SECRET_KEY ? { turnstileSecretKey: env.TURNSTILE_SECRET_KEY } : {}),
    platformDataFile,
    ...(platformDataKey ? { platformDataKey } : {}),
    ...(env.OXYGENACCOUNT_ISSUER
      ? { oxygenAccountIssuer: env.OXYGENACCOUNT_ISSUER }
      : {}),
    ...(env.OXYGENACCOUNT_CLIENT_ID
      ? { oxygenAccountClientId: env.OXYGENACCOUNT_CLIENT_ID }
      : {}),
    ...(env.OXYGENACCOUNT_CLIENT_SECRET
      ? { oxygenAccountClientSecret: env.OXYGENACCOUNT_CLIENT_SECRET }
      : {}),
    ...(v5 ? { v5 } : {}),
  };
}
