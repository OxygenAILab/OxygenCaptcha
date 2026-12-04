import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isIP } from "node:net";
import { z } from "zod";
import {
  getSite,
  siteAllowsAction,
  siteAllowsOrigin,
} from "../site.js";
import type { AppConfig, ChallengeEvidence } from "../types.js";
import type { EdgeContext } from "./edge.js";
import type { V5Service } from "./service.js";
import {
  shieldRequestHost,
  verifyShieldProof,
} from "./shield-proof.js";
import type { V5Store } from "./store.js";

const V5_REQUIRED_VERSION = "5.3";
const SUPPORTED_V5_VERSIONS = ["5.1", "5.2", "5.3"] as const;

const optionalNumber = z.number().finite().optional();

const pointerWindowSchema = z
  .object({
    sampleCount: z.number().int().min(0).optional(),
    durationMs: z.number().int().min(0).optional(),
    pathLengthPx: z.number().min(0).optional(),
    netDisplacementPx: z.number().min(0).optional(),
    pathEfficiency: z.number().min(0).max(1).optional(),
    speedP10: z.number().min(0).optional(),
    speedP50: z.number().min(0).optional(),
    speedP90: z.number().min(0).optional(),
    accelP50: z.number().min(0).optional(),
    accelP90: z.number().min(0).optional(),
    jerkP90: z.number().min(0).optional(),
    curvatureMean: z.number().min(0).optional(),
    directionChanges: z.number().int().min(0).optional(),
    pauseCount: z.number().int().min(0).optional(),
    pauseTotalMs: z.number().int().min(0).optional(),
    clickDownP50Ms: z.number().min(0).optional(),
    clickDownP90Ms: z.number().min(0).optional(),
    coalescedRatio: z.number().min(0).max(1).optional(),
    pointerTypes: z.array(z.enum(["mouse", "pen", "touch"])).max(3).optional(),
  })
  .optional();

const keyboardWindowSchema = z
  .object({
    keyCount: z.number().int().min(0).optional(),
    downUpP50Ms: z.number().min(0).optional(),
    downUpP90Ms: z.number().min(0).optional(),
    flightP10Ms: z.number().min(0).optional(),
    flightP50Ms: z.number().min(0).optional(),
    flightP90Ms: z.number().min(0).optional(),
    intervalEntropy: z.number().min(0).optional(),
    overlapRatio: z.number().min(0).max(1).optional(),
    backspaceRate: z.number().min(0).max(1).optional(),
    compositionCount: z.number().int().min(0).optional(),
    compositionP50Ms: z.number().min(0).optional(),
    pasteRatio: z.number().min(0).max(1).optional(),
    sampleConfidence: z.number().min(0).max(1).optional(),
  })
  .optional();

const behaviorWindowSchema = z.object({
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
  pageClass: z.string().max(64).optional(),
  pointer: pointerWindowSchema,
  keyboard: keyboardWindowSchema,
  visible: z.boolean().optional(),
  focused: z.boolean().optional(),
  sampleConfidence: z.number().min(0).max(1),
});

const edgeContextSchema = z.object({
  nodeId: z.string().min(3).max(128),
  region: z.string().min(2).max(64),
  sourceIp: z.string().refine((value) => isIP(value) !== 0),
  asn: z.number().int().min(0).optional(),
  country: z.string().length(2).optional(),
  observedAt: z.string().datetime(),
  tls: z
    .object({
      version: z.string().max(32).optional(),
      alpn: z.string().max(32).optional(),
      ja4: z.string().max(256).optional(),
      ja4h: z.string().max(256).optional(),
      sniHash: z.string().max(128).optional(),
    })
    .optional(),
  http: z
    .object({
      version: z.enum(["1.1", "2", "3"]).optional(),
      headerCount: z.number().int().min(0).optional(),
      headerOrderHash: z.string().max(128).optional(),
      h2SettingsHash: z.string().max(128).optional(),
      h2WindowHash: z.string().max(128).optional(),
      h2PriorityHash: z.string().max(128).optional(),
    })
    .optional(),
  timing: z
    .object({
      connectionMs: optionalNumber,
      tlsHandshakeMs: optionalNumber,
      requestStartOffsetMs: optionalNumber,
    })
    .optional(),
  riskHints: z
    .object({
      datacenter: z.boolean().optional(),
      proxy: z.boolean().optional(),
      tor: z.boolean().optional(),
      webFetchShape: z.boolean().optional(),
      headlessHeaderProfile: z.boolean().optional(),
    })
    .optional(),
  resourceGraphScore: z.number().min(0).max(100).optional(),
  keyId: z.string().min(3).max(128),
  timestamp: z.string().datetime(),
  nonce: z.string().min(16).max(128),
  signature: z.string().min(32).max(4096).optional(),
});

const fingerprintSchema = z.object({
  compositeId: z.string().min(8).max(128),
  confidence: z.number().min(0).max(1),
  keyProof: z.string().max(8192).optional(),
  components: z.record(z.string().max(64), z.string().max(256)).optional(),
});

const createSessionSchema = z.object({
  siteKey: z.string().min(3).max(128),
  action: z.string().min(1).max(64),
  origin: z.string().url(),
  fingerprint: fingerprintSchema,
  clientContext: z.record(z.string(), z.unknown()).optional(),
  embed: z
    .object({
      backgroundColor: z.string().max(64).optional(),
      width: z.number().int().min(240).max(1200).optional(),
      height: z.number().int().min(72).max(1200).optional(),
      placement: z
        .enum(["inline", "modal", "sidebar", "fullscreen"])
        .optional(),
    })
    .optional(),
  edge: edgeContextSchema.optional(),
});

const telemetrySchema = z.object({
  sessionId: z.string().min(8).max(128),
  sequence: z.number().int().min(0),
  window: behaviorWindowSchema,
});

const assessSchema = z.object({
  sessionId: z.string().min(8).max(128),
  siteKey: z.string().min(3).max(128),
  action: z.string().min(1).max(64),
  requestContext: z.object({
    path: z.string().max(2048).optional(),
    method: z.string().max(16).optional(),
    navigation: z.boolean().optional(),
    protectedAction: z.boolean().optional(),
    resourceGraphScore: z.number().min(0).max(100).optional(),
    webFetchSuspect: z.boolean().optional(),
  }),
  behaviorWindowIds: z.array(z.string()).max(8).optional(),
  edge: edgeContextSchema.optional(),
});

const challengeBehaviorSchema = z
  .object({
    pointer: pointerWindowSchema,
    keyboard: keyboardWindowSchema,
    firstActionDelayMs: z.number().int().min(0).max(900_000).optional(),
    revisionCount: z.number().int().min(0).max(100).optional(),
    sampleConfidence: z.number().min(0).max(1).optional(),
  })
  .optional();

const verifySchema = z
  .object({
    answer: z.string().max(64).optional(),
    selectedIndices: z.array(z.number().int().min(0)).max(16).optional(),
    holdMs: z.number().int().min(0).optional(),
    distance: z.number().min(0).optional(),
    dwellMs: z.number().int().min(0).max(900_000).optional(),
    turnstileToken: z.string().max(2048).optional(),
    challengeBehavior: challengeBehaviorSchema,
    point: z
      .object({
        x: z.number().finite(),
        y: z.number().finite(),
        elapsedMs: z.number().int().min(0),
      })
      .optional(),
    coverageMs: z.number().int().min(0).optional(),
    keyCode: z.string().max(32).optional(),
    angle: z.number().min(-180).max(180).optional(),
  })
  .passthrough();

const clearanceSchema = z.object({
  siteKey: z.string().min(3).max(128),
  action: z.string().min(1).max(64),
  origin: z.string().url(),
  clearanceToken: z.string().max(4096).optional(),
  fingerprint: fingerprintSchema,
  requestContext: z.record(z.string(), z.unknown()).optional(),
  edge: edgeContextSchema.optional(),
});

const siteverifySchema = z.object({
  secret: z.string().min(1).max(512),
  response: z.string().min(1).max(4096),
  action: z.string().min(1).max(64),
  remoteIp: z.string().refine((value) => isIP(value) !== 0).optional(),
});

const heartbeatSchema = z.object({
  edge: edgeContextSchema,
  status: z.enum(["healthy", "degraded", "draining"]).optional(),
  activeConnections: z.number().int().min(0).optional(),
  configVersion: z.string().max(128).optional(),
});

const appealSchema = z.object({
  incidentId: z.string().min(8).max(128),
  email: z.string().email().max(320).optional(),
  message: z.string().min(10).max(4000),
});

const metricsSchema = z.object({
  siteKey: z.string().min(3).max(128),
  since: z.string().datetime().optional(),
  until: z.string().datetime().optional(),
});

const rolloutUpdateSchema = z.object({
  mode: z.enum(["off", "shadow", "challenge", "enforce"]),
  ttlSeconds: z.number().int().min(60).max(86_400),
  reason: z.string().min(8).max(500),
  confirm: z.boolean().optional().default(false),
});

const rolloutResetSchema = z.object({
  reason: z.string().min(8).max(500),
});

async function apiVersionRequired(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const value = request.headers["x-oxygen-challenge-api-version"];
  const normalized = Array.isArray(value) ? value[0] : value;
  if (
    !normalized ||
    !SUPPORTED_V5_VERSIONS.includes(
      normalized as (typeof SUPPORTED_V5_VERSIONS)[number],
    )
  ) {
    await reply.code(426).send({
      error: "api_version_required",
      required_version: V5_REQUIRED_VERSION,
      supported_versions: SUPPORTED_V5_VERSIONS,
    });
    return;
  }
}

function shieldExempt(request: FastifyRequest): boolean {
  const pathname = request.url.split("?")[0];
  return (
    pathname === "/v5/meta" ||
    (request.method === "POST" && pathname === "/v5/siteverify")
  );
}

async function shieldRequired(
  config: AppConfig,
  store: V5Store,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const v5 = config.v5;
  if (!v5?.shieldRequired || shieldExempt(request)) {
    return;
  }
  const verification = verifyShieldProof(
    v5,
    store,
    request.headers,
    {
      method: request.method,
      path: request.url,
      host: shieldRequestHost(request.headers),
      origin: Array.isArray(request.headers.origin)
        ? request.headers.origin[0]
        : request.headers.origin,
      body: request.rawBody,
    },
  );
  if (verification.status === "verified") {
    return;
  }
  await reply
    .code(
      verification.status === "stale" ||
        verification.reason === "SHIELD_NONCE_REPLAYED"
        ? 409
        : 401,
    )
    .send({
      error: verification.reason ?? "SHIELD_PROOF_REQUIRED",
      shieldVerification: verification,
    });
}

function validationError(reply: FastifyReply, error: z.ZodError) {
  return reply.code(400).send({
    error: "INVALID_REQUEST",
    issues: error.issues,
  });
}

function serviceError(reply: FastifyReply, error: unknown) {
  const candidate = error as {
    statusCode?: number;
    code?: string;
    message?: string;
    edgeVerification?: unknown;
  };
  return reply.code(candidate.statusCode ?? 500).send({
    error: candidate.code ?? "V5_INTERNAL_ERROR",
    message: candidate.message ?? "Unexpected v5 error",
    ...(candidate.edgeVerification
      ? { edgeVerification: candidate.edgeVerification }
      : {}),
  });
}

function operatorHeader(request: FastifyRequest): string | undefined {
  const value = request.headers["x-oc-operator"];
  const normalized = Array.isArray(value) ? value[0] : value;
  return typeof normalized === "string" && normalized.trim()
    ? normalized.trim().slice(0, 128)
    : undefined;
}

function siteFor(config: AppConfig, siteKey: string) {
  const site = getSite(config, siteKey);
  if (!site) {
    throw Object.assign(new Error("SITE_NOT_FOUND"), {
      statusCode: 404,
      code: "SITE_NOT_FOUND",
    });
  }
  return site;
}

function requireAction(site: ReturnType<typeof siteFor>, action: string): void {
  if (!siteAllowsAction(site, action)) {
    throw Object.assign(new Error("ACTION_NOT_ALLOWED"), {
      statusCode: 403,
      code: "ACTION_NOT_ALLOWED",
    });
  }
}

export function registerV5Routes(
  app: FastifyInstance,
  config: AppConfig,
  service: V5Service,
  store: V5Store,
): void {
  const v5 = config.v5;
  if (!v5) {
    return;
  }
  const apiAndShield = [
    apiVersionRequired,
    (request: FastifyRequest, reply: FastifyReply) =>
      shieldRequired(config, store, request, reply),
  ];
  const shieldOnly = [
    (request: FastifyRequest, reply: FastifyReply) =>
      shieldRequired(config, store, request, reply),
  ];

  app.get("/v5/meta", async () => ({
    name: "OxygenChallenge",
    version: "26.0.15-v5.3.0",
    apiVersion: V5_REQUIRED_VERSION,
    apiMajor: 5,
    apiMinor: 3,
    supportedApiVersions: SUPPORTED_V5_VERSIONS,
    policyVersion: v5.policyVersion,
    modelVersion: "heuristic-2026-12-04.1",
    schemaVersion: "5.3.0",
    banLadderVersion: "2026-11-29.1",
    challengeFloor: v5.minChallengeSteps,
    edgeSupported: true,
    edgeRequired: v5.edgeRequired,
    shieldRequired: v5.shieldRequired,
    edgeNodes: service.edgeStatus(),
    edgeAlgorithms: v5.shieldRequired
      ? ["request-integrity", "source-ip", "country", "ua-shape"]
      : ["ja4", "ja4h", "http2", "header-order", "tls"],
    edgeProfile: v5.shieldRequired ? "hk2-request-shield" : "full-edge",
    rollout: service.rolloutPolicy(),
    rolloutControl: {
      auth: "site-secret",
      ttlMaxSeconds: 86_400,
      enforceTtlMaxSeconds: 3_600,
    },
    productionStage: "production-operable-rollout-control",
    modelStatus: "heuristic-v0",
    calibrationStatus: "uncalibrated",
    status: v5.testMode ? "test" : "active",
    testMode: v5.testMode,
    banEnabled: v5.banEnabled,
  }));

  app.get("/v5/readyz", async (_request, reply) => {
    try {
      return service.ready();
    } catch (error) {
      return serviceError(reply, error);
    }
  });

  app.post(
    "/v5/sessions",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const parsed = createSessionSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        const site = siteFor(config, parsed.data.siteKey);
        requireAction(site, parsed.data.action);
        if (!siteAllowsOrigin(site, parsed.data.origin)) {
          throw Object.assign(new Error("ORIGIN_NOT_ALLOWED"), {
            statusCode: 403,
            code: "ORIGIN_NOT_ALLOWED",
          });
        }
        const result = service.createSession({
          site,
          siteKey: parsed.data.siteKey,
          action: parsed.data.action,
          origin: parsed.data.origin,
          fingerprint: parsed.data.fingerprint,
          clientContext: parsed.data.clientContext,
          edge: parsed.data.edge as EdgeContext | undefined,
          headers: request.headers,
          rawBody: request.rawBody,
        });
        return reply.code(201).send(result);
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.post(
    "/v5/telemetry",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const parsed = telemetrySchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        return reply.code(202).send(
          service.addTelemetry(
            parsed.data.sessionId,
            parsed.data.sequence,
            parsed.data.window as import("../types.js").BehaviorWindow,
          ),
        );
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.post(
    "/v5/assess",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const parsed = assessSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        const site = siteFor(config, parsed.data.siteKey);
        requireAction(site, parsed.data.action);
        const origin = service.verifyRequestOrigin(site, request.headers);
        return service.assess({
          sessionId: parsed.data.sessionId,
          siteKey: parsed.data.siteKey,
          action: parsed.data.action,
          origin,
          requestContext: parsed.data.requestContext as {
            path?: string | undefined;
            method?: string | undefined;
            navigation?: boolean | undefined;
            protectedAction?: boolean | undefined;
            resourceGraphScore?: number | undefined;
            webFetchSuspect?: boolean | undefined;
          },
          edge: parsed.data.edge as EdgeContext | undefined,
          headers: request.headers,
          rawBody: request.rawBody,
          publicOrigin: v5.publicOrigin,
          ip: request.ip,
        });
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.get(
    "/v5/challenges/:challengeId",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const params = z
        .object({ challengeId: z.string().min(8).max(128) })
        .safeParse(request.params);
      if (!params.success) return validationError(reply, params.error);
      const challenge = service.challenge(
        params.data.challengeId,
        v5.publicOrigin,
      );
      return challenge
        ? challenge
        : reply.code(404).send({ error: "CHALLENGE_NOT_FOUND" });
    },
  );

  app.post(
    "/v5/challenges/:challengeId/verify",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const params = z
        .object({ challengeId: z.string().min(8).max(128) })
        .safeParse(request.params);
      if (!params.success) return validationError(reply, params.error);
      const parsed = verifySchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        return service.verify(
          params.data.challengeId,
          parsed.data as ChallengeEvidence,
          request.headers,
          v5.publicOrigin,
        );
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.post(
    "/v5/clearance/check",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const parsed = clearanceSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        return service.checkClearance({
          siteKey: parsed.data.siteKey,
          action: parsed.data.action,
          origin: parsed.data.origin,
          clearanceToken: parsed.data.clearanceToken,
          fingerprint: parsed.data.fingerprint as {
            compositeId: string;
            confidence: number;
            keyProof?: string | undefined;
          },
          edge: parsed.data.edge as EdgeContext | undefined,
          headers: request.headers,
          rawBody: request.rawBody,
        });
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.post(
    "/v5/metrics/summary",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const parsed = metricsSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      const until = parsed.data.until ? Date.parse(parsed.data.until) : Date.now();
      const since = parsed.data.since
        ? Date.parse(parsed.data.since)
        : until - 24 * 60 * 60 * 1000;
      if (
        !Number.isFinite(since) ||
        !Number.isFinite(until) ||
        since >= until ||
        until - since > 31 * 24 * 60 * 60 * 1000
      ) {
        return reply.code(400).send({
          error: "INVALID_METRICS_WINDOW",
          maxWindowDays: 31,
        });
      }
      try {
        return service.metrics({
          siteKey: parsed.data.siteKey,
          headers: request.headers,
          since,
          until,
        });
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.get(
    "/v5/rollout/:siteKey",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const params = z
        .object({ siteKey: z.string().min(3).max(128) })
        .safeParse(request.params);
      if (!params.success) return validationError(reply, params.error);
      try {
        return service.rolloutStatus({
          siteKey: params.data.siteKey,
          headers: request.headers,
        });
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.put(
    "/v5/rollout/:siteKey",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const params = z
        .object({ siteKey: z.string().min(3).max(128) })
        .safeParse(request.params);
      if (!params.success) return validationError(reply, params.error);
      const parsed = rolloutUpdateSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        return service.updateRollout({
          siteKey: params.data.siteKey,
          headers: request.headers,
          mode: parsed.data.mode,
          ttlSeconds: parsed.data.ttlSeconds,
          reason: parsed.data.reason,
          confirm: parsed.data.confirm,
          actor: operatorHeader(request),
        });
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.delete(
    "/v5/rollout/:siteKey",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const params = z
        .object({ siteKey: z.string().min(3).max(128) })
        .safeParse(request.params);
      if (!params.success) return validationError(reply, params.error);
      const parsed = rolloutResetSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        return service.clearRollout({
          siteKey: params.data.siteKey,
          headers: request.headers,
          reason: parsed.data.reason,
          actor: operatorHeader(request),
        });
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.post(
    "/v5/siteverify",
    { preHandler: apiVersionRequired },
    async (request, reply) => {
      const parsed = siteverifySchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      return service.siteverify(parsed.data);
    },
  );

  app.post(
    "/v5/edge/heartbeat",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const parsed = heartbeatSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        return service.heartbeat({
          edge: parsed.data.edge as EdgeContext,
          headers: request.headers,
          rawBody: request.rawBody,
          status: parsed.data.status as string | undefined,
          activeConnections: parsed.data.activeConnections as number | undefined,
          configVersion: parsed.data.configVersion as string | undefined,
        });
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.get(
    "/v5/incidents/:incidentId",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const params = z
        .object({ incidentId: z.string().min(8).max(128) })
        .safeParse(request.params);
      if (!params.success) return validationError(reply, params.error);
      const incident = service.incident(params.data.incidentId);
      return incident
        ? incident
        : reply.code(404).send({ error: "INCIDENT_NOT_FOUND" });
    },
  );

  app.post(
    "/v5/appeals",
    { preHandler: apiAndShield },
    async (request, reply) => {
      const parsed = appealSchema.safeParse(request.body);
      if (!parsed.success) return validationError(reply, parsed.error);
      try {
        return reply.code(202).send(
          service.appeal(parsed.data as {
            incidentId: string;
            email?: string | undefined;
            message: string;
          }),
        );
      } catch (error) {
        return serviceError(reply, error);
      }
    },
  );

  app.get("/v5/demo", { preHandler: shieldOnly }, async (_request, reply) => {
    if (!v5.testMode) {
      return reply.code(404).send({ error: "NOT_FOUND" });
    }
    reply
      .type("text/html")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'",
      );
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>OxygenChallenge v5.3 Test</title><style>body{margin:0;background:#f5f7fb;color:#172033;font:16px system-ui}main{max-width:760px;margin:48px auto;padding:28px;background:#fff;border-top:4px solid #2364e8}button{min-height:44px;padding:0 16px;border:0;background:#2364e8;color:#fff;font:600 14px system-ui;cursor:pointer}pre{white-space:pre-wrap;background:#f0f3f8;padding:16px;overflow:auto}.test{color:#a33;font-size:12px}</style></head><body><main><h1>OxygenChallenge v5.3</h1><p class="test">TEST ONLY · ${escapeHtml(v5.publicOrigin)}</p><p>该页面验证 v5.3 测试 API、持久化挑战和按站点灰度链路。</p><button id="start">开始测试</button><pre id="out">等待开始</pre></main><script src="/guard.js" data-auto="0"></script><script>
const out=document.getElementById('out');
document.getElementById('start').addEventListener('click',async()=>{
  try{
    out.textContent='正在创建会话…';
    const result=await window.OxygenGuard.start({siteKey:${JSON.stringify(config.sites[0]?.key ?? "oc_v5_test")},action:'submit',protectedAction:true});
    out.textContent=JSON.stringify(result,null,2);
  }catch(error){out.textContent=String(error.stack||error)}
});
</script></body></html>`;
  });

  app.get("/v5/gate", { preHandler: shieldOnly }, async (request, reply) => {
    const query = z
      .object({
        siteKey: z.string().min(3).max(128),
        action: z.string().min(1).max(64).default("submit"),
        origin: z.string().url().optional(),
      })
      .safeParse(request.query);
    if (!query.success) return validationError(reply, query.error);
    reply
      .type("text/html")
      .header("X-Robots-Tag", "noindex, nofollow")
      .header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'",
      );
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>OxygenChallenge Risk Test</title><style>body{margin:0;background:#101827;color:#f6f7f9;font:16px system-ui}main{max-width:760px;margin:48px auto;padding:28px}h1{font:700 30px Georgia,serif}.muted{color:#9aa6b8}button{min-height:44px;margin:12px 0;padding:0 18px;border:0;background:#5cecff;color:#071116;font:700 14px system-ui;cursor:pointer}pre{white-space:pre-wrap;background:#182235;padding:16px;overflow:auto}</style></head><body><main><h1>安全验证</h1><p class="muted">OxygenChallenge v5.3 gate · ${escapeHtml(v5.publicOrigin)}</p><button id="gate-start" hidden>开始风险测试</button><div id="guard"></div><pre id="out">正在启动风险测试…</pre></main><script src="/guard.js" data-sitekey="${escapeHtml(query.data.siteKey)}" data-action="${escapeHtml(query.data.action)}" data-auto="1"></script><script>window.addEventListener('oxygenguard:ready',()=>{const out=document.getElementById('out');const button=document.getElementById('gate-start');out.textContent='风险采集已启动，请点击开始验证。';button.hidden=false;button.addEventListener('click',async()=>{button.hidden=true;try{const r=await window.OxygenGuard.assess({protectedAction:true});out.textContent=JSON.stringify(r,null,2);if(r.challenge&&r.challenge.embedUrl){const frame=document.createElement('iframe');frame.src=r.challenge.embedUrl;frame.style.width='100%';frame.style.height='560px';frame.style.border='0';frame.allow='camera; microphone';document.getElementById('guard').append(frame)}}catch(error){out.textContent=String(error.stack||error)}})},{once:true});</script></body></html>`;
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
