import {
  createHmac,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as verifySignature,
} from "node:crypto";
import type {
  ChallengeSessionSnapshot,
  ChallengeStore,
  VerificationResult,
} from "../challenge.js";
import type { RiskAssessment, RiskRequest, RiskTracker } from "../risk.js";
import { riskFromScore } from "../risk.js";
import {
  getSite,
  requestOrigin,
  secretsMatch,
  siteAllowsAction,
  siteAllowsOrigin,
} from "../site.js";
import type { TokenService } from "../token.js";
import type {
  AppConfig,
  BehaviorWindow,
  ChallengeBehaviorEvidence,
  ChallengeEvidence,
  ChallengeState,
  ChallengeType,
  DeviceClass,
  SiteConfig,
  V5Config,
  V5RolloutMode,
} from "../types.js";
import { verifyEdgeContext, type EdgeContext, type EdgeVerification } from "./edge.js";
import {
  assessAfterChallenge,
  assessV5,
  banDurationSeconds,
  type V5AssessmentResult,
  type V5Decision,
  type V5Scores,
} from "./scoring.js";
import { trustedRiskContext } from "./trusted-context.js";
import {
  V5Store,
  type V5AssessmentRecord,
  type V5IncidentRecord,
  type V5MetricsSummary,
  type V5RolloutEventRecord,
  type V5RolloutOverrideRecord,
  type V5SessionRecord,
} from "./store.js";

const V5_API_VERSION = "5.3" as const;

export type V5PublicSite = {
  siteKey: string;
  action: string;
  origin: string;
};

export type V5ChallengeResult = {
  challengeId: string;
  sessionId: string;
  type: ChallengeType;
  step: number;
  totalSteps: number;
  expiresAt: string;
  prompt: string;
  embedUrl: string;
};

export type V5CreateSessionResponse = {
  apiVersion: typeof V5_API_VERSION;
  sessionId: string;
  expiresAt: string;
  policy: {
    version: string;
    observeThreshold: number;
    challengeThreshold: number;
    minimumChallengeSteps: number;
    rolloutMode: V5RolloutMode;
  };
  telemetry: {
    endpoint: string;
    batchMs: number;
    maxWindowMs: number;
  };
  edgeVerification: EdgeVerification;
};

export type V5AssessResponse = V5AssessmentResult & {
  apiVersion: typeof V5_API_VERSION;
  sessionId: string;
  observedDecision: V5Decision;
  rollout: {
    mode: V5RolloutMode;
    shadow: boolean;
    enforced: boolean;
  };
  challenge?: V5ChallengeResult;
  clearanceToken?: string;
  incident?: V5IncidentRecord;
  expiresAt?: string;
};

export type V5VerifyResponse =
  | {
      stepPassed: true;
      nextChallenge: V5ChallengeResult;
      step: number;
      totalSteps: number;
    }
  | {
      verified: false;
      code: string;
      remainingAttempts?: number;
    }
  | {
      decision: "allow";
      token: string;
      clearanceToken: string;
      expiresAt: string;
      scores: V5Scores;
      policyVersion: string;
    }
  | {
      decision: "challenge";
      token?: never;
      nextChallenge: V5ChallengeResult;
      scores: V5Scores;
      reasonCodes: string[];
    }
  | {
      decision: "blocked";
      token?: never;
      incident: V5IncidentRecord;
      scores: V5Scores;
      reasonCodes: string[];
    };

type ChallengeBehaviorData = {
  items: ChallengeBehaviorEvidence[];
  failures: number;
};

function challengePrompt(type: ChallengeType): string {
  const prompts: Record<ChallengeType, string> = {
    inverse_occlusion: "输入被遮挡区域中可见的数字",
    grid_select: "选择所有符合要求的图标",
    motion_drag: "持续覆盖移动目标",
    audio_sequence: "判断音序中的目标动物",
    calculation: "计算结果",
    key_pointer: "按住指定键并完成拖动",
    pattern_memory: "按相同顺序重复闪烁图案",
    count_flash: "输入短暂出现的圆点数量",
    market_trade: "在低点买入并在高点卖出",
    human_check: "确认当前操作由你本人完成",
    rotate_align: "旋转图形至正确方向",
    semantic_pick: "选择符合语义描述的选项",
    turnstile: "完成 Cloudflare Turnstile",
    hand_motion: "按顺序完成动态手势",
    speech_wave: "按提示朗读指定内容",
  };
  return prompts[type] ?? "完成安全验证";
}

function deviceClassFromUserAgent(userAgent: string): DeviceClass {
  return /Android|iPhone|iPad|iPod|Mobile|Tablet|HarmonyOS/i.test(userAgent)
    ? "mobile"
    : "desktop";
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const body = token.split(".")[1];
  if (!body) {
    throw new Error("Invalid token");
  }
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
}

function authorizationSecret(headers: Record<string, string | string[] | undefined>): string {
  const direct = headers["x-oc-site-secret"];
  if (typeof direct === "string") {
    return direct;
  }
  const authorization = headers.authorization;
  const value = Array.isArray(authorization) ? authorization[0] : authorization;
  return value?.startsWith("Bearer ") ? value.slice(7) : "";
}

function isDeviceProofValid(siteKey: string, action: string, origin: string, fingerprint: {
  keyProof?: string | undefined;
}): boolean {
  if (!fingerprint.keyProof) {
    return false;
  }
  try {
    const parsed = JSON.parse(fingerprint.keyProof) as {
      publicKeyJwk?: JsonWebKey;
      issuedAt?: string;
      payload?: string;
      signature?: string;
    };
    if (
      !parsed.publicKeyJwk ||
      !parsed.issuedAt ||
      !parsed.payload ||
      !parsed.signature
    ) {
      return false;
    }
    const issuedAt = Date.parse(parsed.issuedAt);
    if (!Number.isFinite(issuedAt) || Math.abs(Date.now() - issuedAt) > 10 * 60_000) {
      return false;
    }
    const expectedPayload = `${siteKey}|${action}|${origin}|${parsed.issuedAt}`;
    if (parsed.payload !== expectedPayload) {
      return false;
    }
    return (
      verifySignature as unknown as (
        algorithm: { name: string; dsaEncoding: string },
        data: Buffer,
        key: ReturnType<typeof createPublicKey>,
        signature: Buffer,
      ) => boolean
    )(
      { name: "sha256", dsaEncoding: "ieee-p1363" },
      Buffer.from(parsed.payload),
      createPublicKey({
        key: parsed.publicKeyJwk,
        format: "jwk",
      }),
      Buffer.from(parsed.signature, "base64url"),
    );
  } catch {
    return false;
  }
}

export class V5Service {
  private readonly edgeHealth = new Map<
    string,
    {
      nodeId: string;
      keyId: string;
      status: string;
      activeConnections: number;
      configVersion: string;
      lastSeenAt: number;
    }
  >();

  constructor(
    private readonly config: AppConfig,
    private readonly v5: V5Config,
    private readonly store: V5Store,
    private readonly challenges: ChallengeStore,
    private readonly tokens: TokenService,
    private readonly riskTracker: RiskTracker,
  ) {}

  createSession(input: {
    site: SiteConfig;
    siteKey: string;
    action: string;
    origin: string;
    fingerprint: {
      compositeId: string;
      confidence: number;
      keyProof?: string | undefined;
      components?: Record<string, string> | undefined;
    };
    clientContext?: Record<string, unknown> | undefined;
    edge?: EdgeContext | undefined;
    headers: Record<string, string | string[] | undefined>;
    rawBody?: Buffer | undefined;
  }): V5CreateSessionResponse {
    const edgeVerification = verifyEdgeContext(
      this.v5,
      this.store,
      input.headers,
      input.edge,
      input.rawBody,
    );
    this.requireAcceptableEdge(edgeVerification, Boolean(input.edge));
    const rolloutMode = this.rolloutMode(input.siteKey);
    if (rolloutMode === "off") {
      throw Object.assign(new Error("V5_ROLLOUT_DISABLED"), {
        statusCode: 403,
        code: "V5_ROLLOUT_DISABLED",
      });
    }
    const proofValid = isDeviceProofValid(
      input.siteKey,
      input.action,
      input.origin,
      input.fingerprint,
    );
    const fingerprintConfidence = Math.max(
      0,
      Math.min(
        1,
        input.fingerprint.confidence * (proofValid ? 1 : 0.55) *
          (edgeVerification.status === "verified" ? 1 : 0.85),
      ),
    );
    const now = Date.now();
    const sessionId = `ocs_${randomBytes(18).toString("base64url")}`;
    const expiresAt = now + this.v5.sessionTtlSeconds * 1000;
    const session: V5SessionRecord = {
      id: sessionId,
      siteKey: input.siteKey,
      action: input.action,
      origin: input.origin,
      fingerprintId: input.fingerprint.compositeId,
      fingerprintConfidence,
      data: {
        clientContext: input.clientContext ?? {},
        components: input.fingerprint.components ?? {},
        proofValid,
        edge: input.edge ?? null,
        edgeVerification,
        rolloutMode,
        apiVersion: V5_API_VERSION,
        latestAssessmentId: null,
      },
      createdAt: now,
      expiresAt,
      status: "active",
    };
    this.store.createSession(session);
    return {
      apiVersion: V5_API_VERSION,
      sessionId,
      expiresAt: new Date(expiresAt).toISOString(),
      policy: {
        version: this.v5.policyVersion,
        observeThreshold: this.v5.observeThreshold,
        challengeThreshold: this.v5.challengeThreshold,
        minimumChallengeSteps: this.v5.minChallengeSteps,
        rolloutMode,
      },
      telemetry: {
        endpoint: "/v5/telemetry",
        batchMs: 10_000,
        maxWindowMs: 90_000,
      },
      edgeVerification,
    };
  }

  addTelemetry(
    sessionId: string,
    sequence: number,
    window: BehaviorWindow,
  ): { accepted: boolean; nextSequence: number } {
    const session = this.requireSession(sessionId);
    const result = this.store.addTelemetry(session.id, sequence, window);
    if (result.accepted) {
      this.store.updateSession(session.id, {
        data: {
          ...session.data,
          lastTelemetryAt: Date.now(),
        },
      });
    }
    return result;
  }

  assess(input: {
    sessionId: string;
    siteKey: string;
    action: string;
    origin: string;
    requestContext: {
        path?: string | undefined;
        method?: string | undefined;
        navigation?: boolean | undefined;
        protectedAction?: boolean | undefined;
        resourceGraphScore?: number | undefined;
        webFetchSuspect?: boolean | undefined;
    };
    edge?: EdgeContext | undefined;
    headers: Record<string, string | string[] | undefined>;
    rawBody?: Buffer | undefined;
    publicOrigin?: string | undefined;
    ip: string;
  }): V5AssessResponse {
    const session = this.requireSession(input.sessionId);
    if (
      session.siteKey !== input.siteKey ||
      session.action !== input.action ||
      session.origin !== input.origin
    ) {
      throw Object.assign(new Error("SESSION_SCOPE_MISMATCH"), {
        statusCode: 409,
        code: "SESSION_SCOPE_MISMATCH",
      });
    }
    const storedEdge = session.data.edge as EdgeContext | null | undefined;
    const activeEdge = input.edge ?? storedEdge ?? undefined;
    const edgeVerification = input.edge
      ? verifyEdgeContext(
          this.v5,
          this.store,
          input.headers,
          input.edge,
          input.rawBody,
        )
      : ((session.data.edgeVerification as EdgeVerification | undefined) ?? {
          status: "absent" as const,
        });
    this.requireAcceptableEdge(edgeVerification, Boolean(input.edge));
    const clientContext = session.data.clientContext as Record<string, unknown> | undefined;
    const behaviorWindows = this.store.listTelemetry(session.id);
    const trusted = trustedRiskContext({
      edge: activeEdge,
      verification: edgeVerification,
      headers: input.headers,
      ip: input.ip,
    });
    const riskRequest: RiskRequest = {
      headers: trusted.headers,
      ip: trusted.ip,
    };
    const baseRisk: RiskAssessment = this.riskTracker.assess(
      riskRequest,
      this.config.nodeEnv === "production",
      undefined,
      clientContext as never,
    );
    const protectedAction =
      input.requestContext.protectedAction === true ||
      ["POST", "PUT", "PATCH", "DELETE"].includes(
        (input.requestContext.method ?? "GET").toUpperCase(),
      );
    const assessment = assessV5({
      config: this.v5,
      baseRisk,
      fingerprintConfidence: session.fingerprintConfidence,
      clientContext,
      behaviorWindows,
      edge: activeEdge,
      edgeVerification,
      protectedAction,
      requestRisk: undefined,
    });
    const rolloutMode = this.rolloutMode(input.siteKey);
    const observedDecision = assessment.decision;
    const effectiveDecision = this.effectiveDecision(
      rolloutMode,
      observedDecision,
      "pre",
    );
    const rolloutReasonCodes =
      effectiveDecision === observedDecision
        ? []
        : [`ROLLOUT_${rolloutMode.toUpperCase()}`];
    const assessmentId = `oca_${randomBytes(18).toString("base64url")}`;
    let challenge: V5ChallengeResult | undefined;
    let challengeSessionId: string | undefined;
    if (effectiveDecision === "challenge") {
      const state = this.challenges.create(
        input.siteKey,
        input.action,
        input.origin,
        false,
        undefined,
        riskFromScore(assessment.riskScore),
        Math.max(this.v5.minChallengeSteps, assessment.recommendedSteps),
        false,
        deviceClassFromUserAgent(
          String(trusted.headers["user-agent"] ?? ""),
        ),
        false,
        false,
        [],
        undefined,
        this.v5.testMode ? this.v5.testChallengeTypes : undefined,
      );
      challengeSessionId = state.sessionId;
      if (!state.sessionId) {
        throw Object.assign(new Error("CHALLENGE_SESSION_MISSING"), {
          statusCode: 500,
          code: "CHALLENGE_SESSION_MISSING",
        });
      }
      this.persistChallengeSession(state.sessionId);
      challenge = this.challengeResult(state, input.publicOrigin);
    }
    const now = Date.now();
    const record: V5AssessmentRecord = {
      id: assessmentId,
      sessionId: session.id,
      ...(challengeSessionId ? { challengeSessionId } : {}),
      decision: effectiveDecision,
      observedDecision,
      effectiveDecision,
      rolloutMode,
      apiVersion: V5_API_VERSION,
      riskScore: assessment.riskScore,
      trustScore: assessment.trustScore,
      bns: assessment.scores.behaviorNaturalness,
      cacs: assessment.scores.challengeConsistency,
      ctms: assessment.scores.trajectoryMatch,
      confidence: assessment.scores.confidence,
      policyVersion: this.v5.policyVersion,
      reasonCodes: [...assessment.reasonCodes, ...rolloutReasonCodes],
      edgeVerification: assessment.edgeVerification,
      createdAt: now,
      expiresAt: now + this.v5.auditRetentionDays * 86_400_000,
      data: {
        requestContext: input.requestContext,
        baseRisk: {
          score: baseRisk.score,
          signals: baseRisk.signals,
          reasons: baseRisk.reasons,
        },
        challengeBehaviors: [],
        failureCount: 0,
        rollout: {
          mode: rolloutMode,
          observedDecision,
          effectiveDecision,
        },
      },
    };
    this.store.createAssessment(record);
    this.store.updateSession(session.id, {
      status: effectiveDecision === "challenge" ? "challenged" : "active",
      data: {
        ...session.data,
        edge: activeEdge,
        rolloutMode,
        latestAssessmentId: assessmentId,
      },
    });
    const clearanceToken =
      effectiveDecision === "allow"
        ? this.issueClearanceToken(input.siteKey, input.action, session.fingerprintId)
        : undefined;
    return {
      apiVersion: V5_API_VERSION,
      sessionId: session.id,
      ...assessment,
      decision: effectiveDecision,
      observedDecision,
      reasonCodes: [...assessment.reasonCodes, ...rolloutReasonCodes],
      rollout: {
        mode: rolloutMode,
        shadow: rolloutMode === "shadow",
        enforced:
          rolloutMode !== "shadow" &&
          rolloutMode !== "off" &&
          effectiveDecision === observedDecision,
      },
      ...(challenge ? { challenge } : {}),
      ...(clearanceToken ? { clearanceToken } : {}),
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  }

  verify(
    challengeId: string,
    evidence: ChallengeEvidence,
    headers: Record<string, string | string[] | undefined>,
    publicOrigin?: string,
  ): V5VerifyResponse {
    const state = this.ensureChallenge(challengeId);
    if (!state?.sessionId) {
      return { verified: false, code: "CHALLENGE_NOT_FOUND" };
    }
    const assessment = this.store.getAssessmentByChallengeSession(state.sessionId);
    if (!assessment) {
      return { verified: false, code: "ASSESSMENT_NOT_FOUND" };
    }
    const behaviorData = this.challengeBehaviorData(assessment);
    if (evidence.challengeBehavior) {
      behaviorData.items.push(evidence.challengeBehavior);
    }
    const result: VerificationResult = this.challenges.verify(challengeId, evidence);
    if (result.kind === "failed") {
      behaviorData.failures += 1;
      this.store.updateAssessment(assessment.id, {
        data: {
          ...assessment.data,
          challengeBehaviors: behaviorData.items,
          failureCount: behaviorData.failures,
        },
      });
      if (state.sessionId) {
        this.persistChallengeSession(state.sessionId);
      }
      return {
        verified: false,
        code: result.failure.code,
        ...(result.failure.remainingAttempts !== undefined
          ? { remainingAttempts: result.failure.remainingAttempts }
          : {}),
      };
    }
    if (result.kind === "step") {
      this.store.updateAssessment(assessment.id, {
        data: {
          ...assessment.data,
          challengeBehaviors: behaviorData.items,
          failureCount: behaviorData.failures,
        },
      });
      this.persistChallengeSession(result.session.id);
      return {
        stepPassed: true,
        nextChallenge: this.challengeResult(result.nextState, publicOrigin),
        step: (result.state.stepIndex ?? 0) + 1,
        totalSteps: result.session.totalSteps,
      };
    }
    if (result.kind !== "verified") {
      return { verified: false, code: "CHALLENGE_NOT_VERIFIED" };
    }

    const session = this.store.getSession(assessment.sessionId);
    if (!session) {
      this.tokens.consume(String(decodeJwtPayload(result.receipt.token).jti ?? ""));
      return { verified: false, code: "SESSION_EXPIRED" };
    }
    const telemetry = this.store.listTelemetry(session.id);
    const post = assessAfterChallenge({
      config: this.v5,
      initialRisk: assessment.riskScore,
      behaviorWindows: telemetry,
      challengeBehaviors: behaviorData.items,
      failureCount: behaviorData.failures,
    });
    const rolloutMode = this.rolloutMode(session.siteKey);
    const effectiveDecision = this.effectiveDecision(
      rolloutMode,
      post.decision,
      "post",
    );
    const rolloutReasonCodes =
      effectiveDecision === post.decision
        ? []
        : [`ROLLOUT_${rolloutMode.toUpperCase()}`];
    const tokenPayload = decodeJwtPayload(result.receipt.token);
    const jti = String(tokenPayload.jti ?? "");
    if (!jti) {
      return { verified: false, code: "INVALID_TOKEN" };
    }

    if (effectiveDecision === "blocked") {
      this.tokens.consume(jti);
      this.store.revokeToken(jti);
      const incident = this.createBanIncident(
        session,
        assessment,
        post.reasonCodes,
      );
      if (assessment.challengeSessionId) {
        this.store.deleteChallengeSnapshot(assessment.challengeSessionId);
      }
      this.store.updateAssessment(assessment.id, {
        decision: "blocked",
        observedDecision: post.decision,
        effectiveDecision,
        rolloutMode,
        apiVersion: V5_API_VERSION,
        riskScore: post.riskScore,
        trustScore: post.trustScore,
        bns: post.scores.behaviorNaturalness,
        cacs: post.scores.challengeConsistency,
        ctms: post.scores.trajectoryMatch,
        confidence: post.scores.confidence,
        reasonCodes: [...post.reasonCodes, ...rolloutReasonCodes],
        data: {
          ...assessment.data,
          challengeBehaviors: behaviorData.items,
          failureCount: behaviorData.failures,
          rollout: {
            mode: rolloutMode,
            observedDecision: post.decision,
            effectiveDecision,
          },
        },
      });
      this.store.updateSession(session.id, { status: "blocked" });
      return {
        decision: "blocked",
        incident,
        scores: post.scores,
        reasonCodes: [...post.reasonCodes, ...rolloutReasonCodes],
      };
    }
    if (effectiveDecision === "challenge") {
      this.tokens.consume(jti);
      this.store.revokeToken(jti);
      if (assessment.challengeSessionId) {
        this.store.deleteChallengeSnapshot(assessment.challengeSessionId);
      }
      const nextState = this.challenges.create(
        session.siteKey,
        session.action,
        session.origin,
        false,
        undefined,
        "high",
        this.v5.minChallengeSteps,
        false,
        deviceClassFromUserAgent(
          String(headers["user-agent"] ?? ""),
        ),
        false,
        false,
        [],
        undefined,
        this.v5.testMode ? this.v5.testChallengeTypes : undefined,
      );
      if (!nextState.sessionId) {
        throw Object.assign(new Error("CHALLENGE_SESSION_MISSING"), {
          statusCode: 500,
          code: "CHALLENGE_SESSION_MISSING",
        });
      }
      const nextChallengeSessionId = nextState.sessionId;
      this.persistChallengeSession(nextChallengeSessionId);
      this.store.updateAssessment(assessment.id, {
        decision: "challenge",
        observedDecision: post.decision,
        effectiveDecision,
        rolloutMode,
        apiVersion: V5_API_VERSION,
        riskScore: post.riskScore,
        trustScore: post.trustScore,
        bns: post.scores.behaviorNaturalness,
        cacs: post.scores.challengeConsistency,
        ctms: post.scores.trajectoryMatch,
        confidence: post.scores.confidence,
        reasonCodes: [...post.reasonCodes, ...rolloutReasonCodes],
        challengeSessionId: nextChallengeSessionId,
        data: {
          ...assessment.data,
          challengeBehaviors: behaviorData.items,
          failureCount: behaviorData.failures,
          nextChallengeSessionId,
          rollout: {
            mode: rolloutMode,
            observedDecision: post.decision,
            effectiveDecision,
          },
        },
      });
      return {
        decision: "challenge",
        nextChallenge: this.challengeResult(nextState, publicOrigin),
        scores: post.scores,
        reasonCodes: [...post.reasonCodes, ...rolloutReasonCodes],
      };
    }

    if (assessment.challengeSessionId) {
      this.store.deleteChallengeSnapshot(assessment.challengeSessionId);
    }
    const expiresAt = Number(tokenPayload.exp ?? 0) * 1000;
    const metadata = {
      assessmentId: assessment.id,
      trustScore: post.trustScore,
      riskScore: post.riskScore,
      scores: post.scores,
      policyVersion: this.v5.policyVersion,
      edgeVerification: assessment.edgeVerification,
      apiVersion: V5_API_VERSION,
      rolloutMode,
      observedDecision: post.decision,
      effectiveDecision,
    };
    this.store.registerToken({
      jti,
      assessmentId: assessment.id,
      siteKey: session.siteKey,
      action: session.action,
      metadata,
      expiresAt,
    });
    this.store.updateAssessment(assessment.id, {
      decision: "allow",
      observedDecision: post.decision,
      effectiveDecision,
      rolloutMode,
      apiVersion: V5_API_VERSION,
      riskScore: post.riskScore,
      trustScore: post.trustScore,
      bns: post.scores.behaviorNaturalness,
      cacs: post.scores.challengeConsistency,
      ctms: post.scores.trajectoryMatch,
      confidence: post.scores.confidence,
      reasonCodes: [...post.reasonCodes, ...rolloutReasonCodes],
      data: {
        ...assessment.data,
        challengeBehaviors: behaviorData.items,
        failureCount: behaviorData.failures,
        rollout: {
          mode: rolloutMode,
          observedDecision: post.decision,
          effectiveDecision,
        },
      },
    });
    this.store.updateSession(session.id, { status: "verified" });
    return {
      decision: "allow",
      token: result.receipt.token,
      clearanceToken: this.issueClearanceToken(
        session.siteKey,
        session.action,
        session.fingerprintId,
      ),
      expiresAt: result.receipt.expiresAt,
      scores: post.scores,
      policyVersion: this.v5.policyVersion,
    };
  }

  challenge(
    challengeId: string,
    publicOrigin?: string,
  ): V5ChallengeResult | undefined {
    const state = this.ensureChallenge(challengeId);
    return state ? this.challengeResult(state, publicOrigin) : undefined;
  }

  checkClearance(input: {
    siteKey: string;
    action: string;
    origin: string;
    clearanceToken?: string | undefined;
    fingerprint: { compositeId: string; confidence: number; keyProof?: string | undefined };
    edge?: EdgeContext | undefined;
    headers: Record<string, string | string[] | undefined>;
    rawBody?: Buffer | undefined;
  }): {
    decision: V5Decision;
    reasonCodes: string[];
    policyVersion: string;
    gateUrl?: string;
    retryAfterSeconds?: number;
    incident?: V5IncidentRecord;
    edgeVerification: EdgeVerification;
  } {
    const site = getSite(this.config, input.siteKey);
    if (!site || !secretsMatch(site.secret, authorizationSecret(input.headers))) {
      throw Object.assign(new Error("UNAUTHORIZED"), {
        statusCode: 401,
        code: "UNAUTHORIZED",
      });
    }
    if (!siteAllowsAction(site, input.action) || !siteAllowsOrigin(site, input.origin)) {
      throw Object.assign(new Error("ORIGIN_OR_ACTION_DENIED"), {
        statusCode: 403,
        code: "ORIGIN_OR_ACTION_DENIED",
      });
    }
    const edgeVerification = verifyEdgeContext(
      this.v5,
      this.store,
      input.headers,
      input.edge,
      input.rawBody,
    );
    this.requireAcceptableEdge(edgeVerification, Boolean(input.edge));
    const rolloutMode = this.rolloutMode(input.siteKey);
    const fingerprintHash = this.hmac("fingerprint", input.fingerprint.compositeId);
    const activeBan = this.store.getActiveBan(fingerprintHash);
    if (activeBan) {
      const incident = this.store.getIncident(activeBan.incidentId);
      const effectiveDecision = this.effectiveDecision(
        rolloutMode,
        "blocked",
        "clearance",
      );
      return {
        decision: effectiveDecision,
        reasonCodes: [
          ...activeBan.reasonCodes,
          ...(effectiveDecision === "blocked"
            ? []
            : [`ROLLOUT_${rolloutMode.toUpperCase()}`]),
        ],
        policyVersion: activeBan.policyVersion,
        ...(effectiveDecision === "blocked"
          ? {
              retryAfterSeconds: Math.max(
                1,
                Math.ceil((activeBan.expiresAt - Date.now()) / 1000),
              ),
            }
          : {}),
        ...(effectiveDecision === "challenge"
          ? {
              gateUrl: this.gateUrl(
                input.siteKey,
                input.action,
                input.origin,
              ),
            }
          : {}),
        ...(incident ? { incident } : {}),
        edgeVerification,
      };
    }
    if (
      input.clearanceToken &&
      this.verifyClearanceToken(
        input.clearanceToken,
        input.siteKey,
        input.action,
        input.fingerprint.compositeId,
      )
    ) {
      const effectiveDecision = this.effectiveDecision(
        rolloutMode,
        "allow",
        "clearance",
      );
      return {
        decision: effectiveDecision,
        reasonCodes:
          effectiveDecision === "allow"
            ? []
            : [`ROLLOUT_${rolloutMode.toUpperCase()}`],
        policyVersion: this.v5.policyVersion,
        edgeVerification,
      };
    }
    const effectiveDecision = this.effectiveDecision(
      rolloutMode,
      "challenge",
      "clearance",
    );
    return {
      decision: effectiveDecision,
      reasonCodes: [
        "CLEARANCE_MISSING",
        ...(effectiveDecision === "challenge"
          ? []
          : [`ROLLOUT_${rolloutMode.toUpperCase()}`]),
      ],
      policyVersion: this.v5.policyVersion,
      ...(effectiveDecision === "challenge"
        ? {
            gateUrl: this.gateUrl(
              input.siteKey,
              input.action,
              input.origin,
            ),
          }
        : {}),
      edgeVerification,
    };
  }

  siteverify(input: {
    secret: string;
    response: string;
    action: string;
    remoteIp?: string | undefined;
  }):
    | {
        verified: true;
        decision: "allow";
        assuranceLevel: "A1" | "A2" | "A3";
        policyVersion: string;
        riskBand: number;
        trustBand: number;
        reasonCodes: string[];
        metadata: Record<string, unknown>;
      }
    | {
        verified: false;
        code: string;
      } {
    const site = this.config.sites.find((candidate) =>
      secretsMatch(candidate.secret, input.secret),
    );
    if (!site) {
      return { verified: false, code: "INVALID_SECRET" };
    }
    const verified = this.tokens.verify(
      input.response,
      {
        siteKey: site.key,
        action: input.action,
      },
      { requireIssued: false },
    );
    if (!verified.ok) {
      return { verified: false, code: verified.code };
    }
    const stored = this.store.getToken(verified.payload.jti);
    if (!stored) {
      // Existing v1/v2/v4 widgets mint the same signed one-time token into the
      // shared TokenService. Accept that token once at the v5 entry point so
      // consumers can move their server contract first, then adopt the v5
      // telemetry/challenge flow without a flag day.
      if (!siteAllowsAction(site, verified.payload.action)) {
        return { verified: false, code: "ACTION_NOT_ALLOWED" };
      }
      if (
        !this.store.consumeLegacyToken(
          verified.payload.jti,
          verified.payload.exp * 1000,
        )
      ) {
        return { verified: false, code: "TOKEN_REPLAYED" };
      }
      this.tokens.consume(verified.payload.jti);
      return {
        verified: true,
        decision: "allow",
        assuranceLevel: verified.payload.assuranceLevel,
        policyVersion: this.v5.policyVersion,
        riskBand: 8,
        trustBand: 1,
        reasonCodes: ["LEGACY_WIDGET_TOKEN_COMPAT"],
        metadata: {
          compatibility: "legacy-widget-token",
          challengeTs: new Date(verified.payload.iat * 1000).toISOString(),
        },
      };
    }
    if (stored.consumed) {
      this.tokens.consume(verified.payload.jti);
      return { verified: false, code: "TOKEN_REPLAYED" };
    }
    if (!this.store.consumeToken(verified.payload.jti)) {
      return { verified: false, code: "TOKEN_REPLAYED" };
    }
    this.tokens.consume(verified.payload.jti);
    const trustScore = Number(stored.metadata.trustScore ?? 0);
    const riskScore = Number(stored.metadata.riskScore ?? 100);
    const trustBand = Math.max(1, Math.min(8, Math.ceil(trustScore / 12.5) || 1));
    const riskBand = Math.max(1, Math.min(8, Math.ceil(riskScore / 12.5) || 1));
    return {
      verified: true,
      decision: "allow",
      assuranceLevel: "A1",
      policyVersion: String(stored.metadata.policyVersion ?? this.v5.policyVersion),
      riskBand,
      trustBand,
      reasonCodes: [],
      metadata: stored.metadata,
    };
  }

  heartbeat(input: {
    edge: EdgeContext;
    headers: Record<string, string | string[] | undefined>;
    rawBody?: Buffer | undefined;
    status?: string | undefined;
    activeConnections?: number | undefined;
    configVersion?: string | undefined;
  }) {
    const verification = verifyEdgeContext(
      this.v5,
      this.store,
      input.headers,
      input.edge,
      input.rawBody,
    );
    if (verification.status !== "verified") {
      throw Object.assign(new Error(verification.reason ?? "INVALID_EDGE"), {
        statusCode: verification.status === "stale" ? 409 : 401,
        code: verification.reason ?? "INVALID_EDGE",
        edgeVerification: verification,
      });
    }
    const nodeId = input.edge.nodeId;
    this.edgeHealth.set(nodeId, {
      nodeId,
      keyId: input.edge.keyId,
      status: input.status ?? "healthy",
      activeConnections: input.activeConnections ?? 0,
      configVersion: input.configVersion ?? "v5.3",
      lastSeenAt: Date.now(),
    });
    return {
      accepted: true as const,
      serverTime: new Date().toISOString(),
      recommendedHeartbeatSeconds: 30,
      policyVersion: this.v5.policyVersion,
      configVersion: input.configVersion ?? "v5.3",
    };
  }

  edgeStatus(): Array<{
    nodeId: string;
    keyId: string;
    status: string;
    activeConnections: number;
    configVersion: string;
    lastSeenAt: string;
  }> {
    const staleAfterMs = 90_000;
    const now = Date.now();
    return [...this.edgeHealth.values()]
      .sort((left, right) => left.nodeId.localeCompare(right.nodeId))
      .map((entry) => ({
        ...entry,
        status:
          now - entry.lastSeenAt > staleAfterMs ? "stale" : entry.status,
        lastSeenAt: new Date(entry.lastSeenAt).toISOString(),
      }));
  }

  rolloutPolicy(): {
    default: V5RolloutMode;
    bySite: Record<string, V5RolloutMode>;
  } {
    return {
      default: this.v5.rolloutDefault,
      bySite: Object.fromEntries(
        this.config.sites.map((site) => [
          site.key,
          this.rolloutMode(site.key),
        ]),
      ),
    };
  }

  rolloutStatus(input: {
    siteKey: string;
    headers: Record<string, string | string[] | undefined>;
  }): {
    apiVersion: typeof V5_API_VERSION;
    siteKey: string;
    mode: V5RolloutMode;
    source: "environment" | "override";
    environmentMode: V5RolloutMode;
    override: V5RolloutOverrideRecord | null;
    latestChange: V5RolloutEventRecord | null;
  } {
    const site = this.authorizedSite(input.siteKey, input.headers);
    return this.rolloutStatusForSite(site.key);
  }

  updateRollout(input: {
    siteKey: string;
    headers: Record<string, string | string[] | undefined>;
    mode: V5RolloutMode;
    ttlSeconds: number;
    reason: string;
    confirm: boolean;
    actor?: string | undefined;
  }): {
    apiVersion: typeof V5_API_VERSION;
    siteKey: string;
    mode: V5RolloutMode;
    source: "environment" | "override";
    environmentMode: V5RolloutMode;
    override: V5RolloutOverrideRecord | null;
    latestChange: V5RolloutEventRecord | null;
  } {
    const site = this.authorizedSite(input.siteKey, input.headers);
    if ((input.mode === "enforce" || input.mode === "off") && !input.confirm) {
      throw Object.assign(new Error("ROLLOUT_CONFIRMATION_REQUIRED"), {
        statusCode: 409,
        code: "ROLLOUT_CONFIRMATION_REQUIRED",
      });
    }
    if (input.mode === "enforce" && input.ttlSeconds > 3_600) {
      throw Object.assign(new Error("ROLLOUT_TTL_TOO_LONG"), {
        statusCode: 400,
        code: "ROLLOUT_TTL_TOO_LONG",
        message: "enforce overrides may not exceed 3600 seconds",
      });
    }
    const previousMode = this.rolloutMode(site.key);
    const actor = input.actor?.trim() || `site:${site.key}`;
    this.store.setRolloutOverride({
      siteKey: site.key,
      previousMode,
      mode: input.mode,
      actor,
      reason: input.reason,
      expiresAt: Date.now() + input.ttlSeconds * 1000,
    });
    return this.rolloutStatusForSite(site.key);
  }

  clearRollout(input: {
    siteKey: string;
    headers: Record<string, string | string[] | undefined>;
    reason: string;
    actor?: string | undefined;
  }): {
    apiVersion: typeof V5_API_VERSION;
    siteKey: string;
    mode: V5RolloutMode;
    source: "environment" | "override";
    environmentMode: V5RolloutMode;
    override: V5RolloutOverrideRecord | null;
    latestChange: V5RolloutEventRecord | null;
  } {
    const site = this.authorizedSite(input.siteKey, input.headers);
    const previousMode = this.rolloutMode(site.key);
    const actor = input.actor?.trim() || `site:${site.key}`;
    this.store.clearRolloutOverride({
      siteKey: site.key,
      previousMode,
      actor,
      reason: input.reason,
    });
    return this.rolloutStatusForSite(site.key);
  }

  metrics(input: {
    siteKey: string;
    headers: Record<string, string | string[] | undefined>;
    since: number;
    until: number;
  }): V5MetricsSummary & {
    apiVersion: typeof V5_API_VERSION;
    siteKey: string;
    window: { from: string; to: string };
    rolloutMode: V5RolloutMode;
    rolloutSource: "environment" | "override";
    latestRolloutChange: V5RolloutEventRecord | null;
  } {
    const site = this.authorizedSite(input.siteKey, input.headers);
    const status = this.rolloutStatusForSite(site.key);
    return {
      apiVersion: V5_API_VERSION,
      siteKey: site.key,
      window: {
        from: new Date(input.since).toISOString(),
        to: new Date(input.until).toISOString(),
      },
      rolloutMode: status.mode,
      rolloutSource: status.source,
      latestRolloutChange: status.latestChange,
      ...this.store.assessmentMetrics(site.key, input.since, input.until),
    };
  }

  ready(): {
    status: "ready";
    database: "ok";
    rolloutDefault: V5RolloutMode;
  } {
    if (!this.store.ready()) {
      throw Object.assign(new Error("V5_STORE_NOT_READY"), {
        statusCode: 503,
        code: "V5_STORE_NOT_READY",
      });
    }
    return {
      status: "ready",
      database: "ok",
      rolloutDefault: this.v5.rolloutDefault,
    };
  }

  incident(id: string): V5IncidentRecord | undefined {
    return this.store.getIncident(id);
  }

  appeal(input: {
    incidentId: string;
    email?: string | undefined;
    message: string;
  }): { appealId: string; status: "received"; createdAt: string } {
    const incident = this.store.getIncident(input.incidentId);
    if (!incident) {
      throw Object.assign(new Error("INCIDENT_NOT_FOUND"), {
        statusCode: 404,
        code: "INCIDENT_NOT_FOUND",
      });
    }
    const appealId = `oap_${randomBytes(12).toString("base64url")}`;
    const createdAt = Date.now();
    this.store.createAppeal({
      id: appealId,
      incidentId: input.incidentId,
      ...(input.email ? { email: input.email } : {}),
      message: input.message,
      createdAt,
    });
    return {
      appealId,
      status: "received",
      createdAt: new Date(createdAt).toISOString(),
    };
  }

  verifyRequestOrigin(
    site: SiteConfig,
    headers: Record<string, string | string[] | undefined>,
  ): string {
    const originHeader = Array.isArray(headers.origin) ? headers.origin[0] : headers.origin;
    const refererHeader = Array.isArray(headers.referer) ? headers.referer[0] : headers.referer;
    const origin = requestOrigin(originHeader, refererHeader);
    if (!siteAllowsOrigin(site, origin)) {
      throw Object.assign(new Error("ORIGIN_NOT_ALLOWED"), {
        statusCode: 403,
        code: "ORIGIN_NOT_ALLOWED",
      });
    }
    return origin ?? "";
  }

  issueClearanceToken(siteKey: string, action: string, fingerprintId: string): string {
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        siteKey,
        action,
        fingerprintId,
        iat: now,
        exp: now + this.v5.clearanceTtlSeconds,
        jti: randomUUID(),
      }),
    ).toString("base64url");
    const signature = createHmac("sha256", this.v5.clearanceSecret)
      .update(payload)
      .digest("base64url");
    return `${payload}.${signature}`;
  }

  verifyClearanceToken(
    token: string,
    siteKey: string,
    action: string,
    fingerprintId: string,
  ): boolean {
    const [payload, signature] = token.split(".");
    if (!payload || !signature) {
      return false;
    }
    const expected = createHmac("sha256", this.v5.clearanceSecret)
      .update(payload)
      .digest();
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return false;
    }
    try {
      const decoded = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      ) as {
        siteKey?: string;
        action?: string;
        fingerprintId?: string;
        exp?: number;
      };
      return (
        decoded.siteKey === siteKey &&
        decoded.action === action &&
        decoded.fingerprintId === fingerprintId &&
        Number(decoded.exp ?? 0) > Math.floor(Date.now() / 1000)
      );
    } catch {
      return false;
    }
  }

  private requireSession(sessionId: string): V5SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session || session.expiresAt <= Date.now()) {
      throw Object.assign(new Error("SESSION_EXPIRED"), {
        statusCode: 409,
        code: "SESSION_EXPIRED",
      });
    }
    return session;
  }

  private rolloutMode(siteKey: string): V5RolloutMode {
    return (
      this.store.getRolloutOverride(siteKey)?.mode ??
      this.v5.rolloutBySite[siteKey] ??
      this.v5.rolloutDefault
    );
  }

  private authorizedSite(
    siteKey: string,
    headers: Record<string, string | string[] | undefined>,
  ): SiteConfig {
    const site = getSite(this.config, siteKey);
    if (!site || !secretsMatch(site.secret, authorizationSecret(headers))) {
      throw Object.assign(new Error("UNAUTHORIZED"), {
        statusCode: 401,
        code: "UNAUTHORIZED",
      });
    }
    return site;
  }

  private rolloutStatusForSite(siteKey: string): {
    apiVersion: typeof V5_API_VERSION;
    siteKey: string;
    mode: V5RolloutMode;
    source: "environment" | "override";
    environmentMode: V5RolloutMode;
    override: V5RolloutOverrideRecord | null;
    latestChange: V5RolloutEventRecord | null;
  } {
    const environmentMode =
      this.v5.rolloutBySite[siteKey] ?? this.v5.rolloutDefault;
    const override = this.store.getRolloutOverride(siteKey);
    return {
      apiVersion: V5_API_VERSION,
      siteKey,
      mode: override?.mode ?? environmentMode,
      source: override ? "override" : "environment",
      environmentMode,
      override: override ?? null,
      latestChange: this.store.latestRolloutEvent(siteKey) ?? null,
    };
  }

  private effectiveDecision(
    mode: V5RolloutMode,
    observedDecision: V5Decision,
    phase: "pre" | "post" | "clearance",
  ): V5Decision {
    if (mode === "off" || mode === "shadow") {
      return phase === "post" ? "allow" : "observe";
    }
    if (mode === "challenge" && observedDecision === "blocked") {
      return "challenge";
    }
    return observedDecision;
  }

  private gateUrl(siteKey: string, action: string, origin: string): string {
    const gate = new URL("/v5/gate", this.v5.publicOrigin);
    gate.searchParams.set("siteKey", siteKey);
    gate.searchParams.set("action", action);
    gate.searchParams.set("origin", origin);
    return gate.toString();
  }

  private ensureChallenge(challengeId: string): ChallengeState | undefined {
    const active = this.challenges.getForAsset(challengeId);
    if (active) {
      return active;
    }
    const snapshot = this.store.getChallengeSnapshotByChallengeId(challengeId);
    if (!snapshot) {
      return undefined;
    }
    if (!this.challenges.restoreSession(snapshot)) {
      this.store.deleteChallengeSnapshot(snapshot.session.id);
      return undefined;
    }
    return this.challenges.getForAsset(challengeId);
  }

  restoreChallenge(challengeId: string): ChallengeState | undefined {
    return this.ensureChallenge(challengeId);
  }

  restoreSession(sessionId: string): boolean {
    if (this.challenges.getSession(sessionId)) {
      return true;
    }
    const snapshot = this.store.getChallengeSnapshotBySessionId(sessionId);
    if (!snapshot) {
      return false;
    }
    if (!this.challenges.restoreSession(snapshot)) {
      this.store.deleteChallengeSnapshot(sessionId);
      return false;
    }
    return Boolean(this.challenges.currentState(sessionId));
  }

  saveSession(sessionId: string): void {
    this.persistChallengeSession(sessionId);
  }

  private persistChallengeSession(sessionId: string): void {
    const snapshot: ChallengeSessionSnapshot | undefined =
      this.challenges.snapshotSession(sessionId);
    if (!snapshot) {
      this.store.deleteChallengeSnapshot(sessionId);
      return;
    }
    this.store.saveChallengeSnapshot(
      sessionId,
      snapshot.challenges.map((state) => state.id),
      snapshot,
      snapshot.session.expiresAt,
    );
  }

  private requireAcceptableEdge(
    verification: EdgeVerification,
    edgeAttempted: boolean,
  ): void {
    if (verification.status === "verified") {
      return;
    }
    if (!edgeAttempted && !this.v5.edgeRequired) {
      return;
    }
    throw Object.assign(
      new Error(verification.reason ?? "EDGE_CONTEXT_REQUIRED"),
      {
        statusCode: 409,
        code: verification.reason ?? "EDGE_CONTEXT_REQUIRED",
        edgeVerification: verification,
      },
    );
  }

  private challengeResult(state: {
    id: string;
    sessionId?: string;
    type: ChallengeType;
    stepIndex?: number;
    totalSteps?: number;
    expiresAt: number;
  }, publicOrigin = this.v5.publicOrigin): V5ChallengeResult {
    if (!state.sessionId) {
      throw new Error("Challenge state is missing a session");
    }
    const embed = new URL("/embed", publicOrigin);
    embed.searchParams.set("session", state.sessionId);
    embed.searchParams.set("apiVersion", "4");
    embed.searchParams.set("launch", "1");
    if (this.v5.testMode && this.config.nodeEnv !== "production") {
      embed.searchParams.set("test", "1");
    }
    return {
      challengeId: state.id,
      sessionId: state.sessionId,
      type: state.type,
      step: (state.stepIndex ?? 0) + 1,
      totalSteps: state.totalSteps ?? 1,
      expiresAt: new Date(state.expiresAt).toISOString(),
      prompt: challengePrompt(state.type),
      embedUrl: embed.toString(),
    };
  }

  private challengeBehaviorData(assessment: V5AssessmentRecord): ChallengeBehaviorData {
    const items = Array.isArray(assessment.data.challengeBehaviors)
      ? (assessment.data.challengeBehaviors as ChallengeBehaviorData["items"])
      : [];
    const failures = Number(assessment.data.failureCount ?? 0);
    return { items: [...items], failures };
  }

  private createBanIncident(
    session: V5SessionRecord,
    assessment: V5AssessmentRecord,
    reasonCodes: string[],
  ): V5IncidentRecord {
    const fingerprintHash = this.hmac("fingerprint", session.fingerprintId);
    const ip = String(
      (session.data.edge as EdgeContext | undefined)?.sourceIp ?? "unknown",
    );
    const ipHash = this.hmac("ip", ip);
    const offenseLevel = this.store.getLastOffenseLevel(fingerprintHash) + 1;
    const durationSeconds = banDurationSeconds(this.v5, offenseLevel);
    const now = Date.now();
    const incidentId = `oci_${randomBytes(14).toString("base64url")}`;
    const incident: V5IncidentRecord = {
      id: incidentId,
      sessionId: session.id,
      fingerprintHash,
      ipHash,
      status: "blocked",
      reasonCodes,
      createdAt: now,
      expiresAt: now + durationSeconds * 1000,
      data: {
        assessmentId: assessment.id,
        offenseLevel,
        durationSeconds,
        policyVersion: this.v5.policyVersion,
      },
    };
    this.store.createIncident(incident);
    this.store.upsertBan({
      fingerprintHash,
      ipHash,
      offenseLevel,
      reasonCodes,
      policyVersion: this.v5.policyVersion,
      incidentId,
      startsAt: now,
      expiresAt: now + durationSeconds * 1000,
    });
    return incident;
  }

  private hmac(kind: string, value: string): string {
    return createHmac("sha256", this.v5.clearanceSecret)
      .update(`${kind}:${value}`)
      .digest("base64url");
  }
}
