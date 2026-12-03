import type { RiskAssessment } from "../risk.js";
import type {
  BehaviorWindow,
  ChallengeBehaviorEvidence,
  KeyboardWindow,
  PointerWindow,
  V5Config,
} from "../types.js";
import type { EdgeContext, EdgeVerification } from "./edge.js";

export type V5Scores = {
  behaviorNaturalness: number;
  challengeConsistency: number;
  trajectoryMatch: number;
  confidence: number;
};

export type V5Decision =
  | "allow"
  | "observe"
  | "challenge"
  | "deny_redirect"
  | "blocked";

export type V5AssessmentResult = {
  decision: V5Decision;
  riskScore: number;
  trustScore: number;
  band: number;
  minimumSteps: number;
  recommendedSteps: number;
  scores: V5Scores;
  reasonCodes: string[];
  edgeVerification: EdgeVerification;
};

export type V5PostChallengeResult = {
  decision: V5Decision;
  riskScore: number;
  trustScore: number;
  scores: V5Scores;
  reasonCodes: string[];
  shouldBan: boolean;
};

const DEFAULT_POINTER: PointerWindow = {
  sampleCount: 0,
  durationMs: 0,
  pathLengthPx: 0,
  netDisplacementPx: 0,
  pathEfficiency: 0,
  speedP10: 0,
  speedP50: 0,
  speedP90: 0,
  accelP50: 0,
  accelP90: 0,
  jerkP90: 0,
  curvatureMean: 0,
  directionChanges: 0,
  pauseCount: 0,
  pauseTotalMs: 0,
  clickDownP50Ms: 0,
  clickDownP90Ms: 0,
  coalescedRatio: 0,
  pointerTypes: [],
};

const DEFAULT_KEYBOARD: KeyboardWindow = {
  keyCount: 0,
  downUpP50Ms: 0,
  downUpP90Ms: 0,
  flightP10Ms: 0,
  flightP50Ms: 0,
  flightP90Ms: 0,
  intervalEntropy: 0,
  overlapRatio: 0,
  backspaceRate: 0,
  compositionCount: 0,
  compositionP50Ms: 0,
  pasteRatio: 0,
  sampleConfidence: 0,
};

function clamp(value: number, minimum = 0, maximum = 100): number {
  return Math.max(minimum, Math.min(maximum, value));
}

function average(values: number[]): number {
  return values.length === 0
    ? 0
    : values.reduce((total, value) => total + value, 0) / values.length;
}

function weightedAverage(values: Array<{ value: number; weight: number }>): number {
  const weight = values.reduce((total, entry) => total + entry.weight, 0);
  if (weight <= 0) {
    return 0;
  }
  return values.reduce((total, entry) => total + entry.value * entry.weight, 0) / weight;
}

function mergePointer(
  entries: Array<Partial<PointerWindow> | undefined>,
): PointerWindow {
  const values = entries.filter((entry): entry is Partial<PointerWindow> => Boolean(entry));
  if (values.length === 0) {
    return { ...DEFAULT_POINTER };
  }
  const weighted = (field: keyof PointerWindow): number =>
    weightedAverage(
      values.map((entry) => ({
        value: Number(entry[field] ?? 0),
        weight: Math.max(1, Number(entry.sampleCount ?? 0)),
      })),
    );
  const pointerTypes = [
    ...new Set(values.flatMap((entry) => entry.pointerTypes ?? [])),
  ] as PointerWindow["pointerTypes"];
  return {
    sampleCount: values.reduce((total, entry) => total + Number(entry.sampleCount ?? 0), 0),
    durationMs: values.reduce((total, entry) => total + Number(entry.durationMs ?? 0), 0),
    pathLengthPx: values.reduce((total, entry) => total + Number(entry.pathLengthPx ?? 0), 0),
    netDisplacementPx: values.reduce(
      (total, entry) => total + Number(entry.netDisplacementPx ?? 0),
      0,
    ),
    pathEfficiency: weighted("pathEfficiency"),
    speedP10: weighted("speedP10"),
    speedP50: weighted("speedP50"),
    speedP90: weighted("speedP90"),
    accelP50: weighted("accelP50"),
    accelP90: weighted("accelP90"),
    jerkP90: weighted("jerkP90"),
    curvatureMean: weighted("curvatureMean"),
    directionChanges: values.reduce(
      (total, entry) => total + Number(entry.directionChanges ?? 0),
      0,
    ),
    pauseCount: values.reduce((total, entry) => total + Number(entry.pauseCount ?? 0), 0),
    pauseTotalMs: values.reduce(
      (total, entry) => total + Number(entry.pauseTotalMs ?? 0),
      0,
    ),
    clickDownP50Ms: weighted("clickDownP50Ms"),
    clickDownP90Ms: weighted("clickDownP90Ms"),
    coalescedRatio: weighted("coalescedRatio"),
    pointerTypes,
  };
}

function mergeKeyboard(
  entries: Array<Partial<KeyboardWindow> | undefined>,
): KeyboardWindow {
  const values = entries.filter((entry): entry is Partial<KeyboardWindow> => Boolean(entry));
  if (values.length === 0) {
    return { ...DEFAULT_KEYBOARD };
  }
  const weighted = (field: keyof KeyboardWindow): number =>
    weightedAverage(
      values.map((entry) => ({
        value: Number(entry[field] ?? 0),
        weight: Math.max(1, Number(entry.keyCount ?? 0)),
      })),
    );
  return {
    keyCount: values.reduce((total, entry) => total + Number(entry.keyCount ?? 0), 0),
    downUpP50Ms: weighted("downUpP50Ms"),
    downUpP90Ms: weighted("downUpP90Ms"),
    flightP10Ms: weighted("flightP10Ms"),
    flightP50Ms: weighted("flightP50Ms"),
    flightP90Ms: weighted("flightP90Ms"),
    intervalEntropy: weighted("intervalEntropy"),
    overlapRatio: weighted("overlapRatio"),
    backspaceRate: weighted("backspaceRate"),
    compositionCount: values.reduce(
      (total, entry) => total + Number(entry.compositionCount ?? 0),
      0,
    ),
    compositionP50Ms: weighted("compositionP50Ms"),
    pasteRatio: weighted("pasteRatio"),
    sampleConfidence: weighted("sampleConfidence"),
  };
}

export function scoreBehaviorNaturalness(windows: BehaviorWindow[]): {
  score: number;
  confidence: number;
  pointer: PointerWindow;
  keyboard: KeyboardWindow;
} {
  const pointer = mergePointer(windows.map((window) => window.pointer));
  const keyboard = mergeKeyboard(windows.map((window) => window.keyboard));
  const sampleCount = pointer.sampleCount + keyboard.keyCount;
  const averageConfidence = average(
    windows.map((window) => clamp(window.sampleConfidence, 0, 1)),
  );
  const confidence = clamp(
    Math.min(1, sampleCount / 80) * (0.4 + averageConfidence * 0.6),
    0,
    1,
  );
  let score = 55;

  if (pointer.sampleCount >= 20) score += 8;
  if (pointer.directionChanges >= Math.max(4, pointer.sampleCount / 12)) score += 5;
  if (pointer.pauseCount > 0) score += 5;
  const speedSpread =
    pointer.speedP90 / Math.max(0.5, pointer.speedP10);
  if (speedSpread >= 1.8 && speedSpread <= 80) score += 7;
  if (pointer.pathEfficiency > 0.04 && pointer.pathEfficiency < 0.92) score += 4;
  if (pointer.pathEfficiency >= 0.995) score -= 7;
  if (pointer.jerkP90 > 0.005) score += 5;
  if (pointer.clickDownP50Ms >= 25 && pointer.clickDownP50Ms <= 350) score += 3;
  if (pointer.coalescedRatio > 0 && pointer.coalescedRatio < 1) score += 2;

  if (keyboard.keyCount >= 10) score += 6;
  if (keyboard.flightP90Ms > keyboard.flightP10Ms * 1.25) score += 6;
  if (keyboard.intervalEntropy >= 1.4) score += 5;
  if (keyboard.overlapRatio > 0 && keyboard.overlapRatio < 0.8) score += 3;
  if (keyboard.backspaceRate > 0) score += 2;
  if (keyboard.compositionCount > 0) score += 2;

  if (pointer.sampleCount > 30 && pointer.directionChanges <= 1) score -= 18;
  if (pointer.sampleCount > 30 && pointer.jerkP90 <= 0.001) score -= 12;
  if (keyboard.keyCount > 20 && keyboard.intervalEntropy < 0.7) score -= 14;
  if (sampleCount < 8) score = average([score, 50]);

  return {
    score: clamp(Math.round(score)),
    confidence,
    pointer,
    keyboard,
  };
}

function relativeDelta(left: number, right: number, floor: number): number {
  return Math.abs(left - right) / Math.max(floor, Math.abs(left), Math.abs(right));
}

export function scoreTrajectoryMatch(
  siteWindows: BehaviorWindow[],
  challengeBehaviors: ChallengeBehaviorEvidence[],
): { score: number; confidence: number } {
  const sitePointer = mergePointer(siteWindows.map((window) => window.pointer));
  const challengePointer = mergePointer(
    challengeBehaviors.map((behavior) => behavior.pointer),
  );
  const siteSamples = sitePointer.sampleCount;
  const challengeSamples = challengePointer.sampleCount;
  const confidence = clamp(
    Math.min(1, siteSamples / 60) * Math.min(1, challengeSamples / 35),
    0,
    1,
  );
  if (siteSamples < 8 || challengeSamples < 6) {
    return { score: 50, confidence: confidence * 0.4 };
  }

  const deltas = [
    relativeDelta(sitePointer.speedP50, challengePointer.speedP50, 0.5),
    relativeDelta(sitePointer.speedP90, challengePointer.speedP90, 1),
    relativeDelta(sitePointer.accelP90, challengePointer.accelP90, 0.05),
    relativeDelta(sitePointer.jerkP90, challengePointer.jerkP90, 0.01),
    relativeDelta(sitePointer.curvatureMean, challengePointer.curvatureMean, 0.02),
    relativeDelta(sitePointer.pathEfficiency, challengePointer.pathEfficiency, 0.12),
    relativeDelta(
      sitePointer.directionChanges / Math.max(1, siteSamples),
      challengePointer.directionChanges / Math.max(1, challengeSamples),
      0.02,
    ),
    relativeDelta(
      sitePointer.pauseCount / Math.max(1, siteSamples),
      challengePointer.pauseCount / Math.max(1, challengeSamples),
      0.01,
    ),
  ];
  const distance = Math.min(1, average(deltas));
  let score = 100 * (1 - distance);
  if (distance < 0.015 && siteSamples > 40 && challengeSamples > 25) {
    score -= 12;
  }
  return { score: clamp(Math.round(score)), confidence };
}

export function scoreChallengeConsistency(
  challengeBehaviors: ChallengeBehaviorEvidence[],
  failureCount = 0,
): { score: number; confidence: number } {
  if (challengeBehaviors.length === 0) {
    return { score: 50, confidence: 0.1 };
  }
  const confidence = clamp(
    average(
      challengeBehaviors.map((behavior) =>
        clamp(behavior.sampleConfidence ?? 0.2, 0, 1),
      ),
    ),
    0,
    1,
  );
  let score = 60;
  const delays = challengeBehaviors
    .map((behavior) => behavior.firstActionDelayMs ?? 0)
    .filter((value) => value > 0);
  if (delays.length > 0) {
    const plausible = delays.filter((value) => value >= 120 && value <= 8_000).length;
    score += (plausible / delays.length) * 12 - 6;
    if (delays.some((value) => value < 80)) score -= 15;
    if (delays.length > 1) {
      const mean = average(delays);
      const variance = average(delays.map((value) => (value - mean) ** 2));
      const cv = Math.sqrt(variance) / Math.max(1, mean);
      if (cv >= 0.08 && cv <= 1.2) score += 6;
      if (cv < 0.01) score -= 8;
    }
  }
  const revisionCount = challengeBehaviors.reduce(
    (total, behavior) => total + (behavior.revisionCount ?? 0),
    0,
  );
  if (revisionCount > 0 && revisionCount <= challengeBehaviors.length * 3) score += 4;
  const pointerSamples = challengeBehaviors.reduce(
    (total, behavior) => total + (behavior.pointer?.sampleCount ?? 0),
    0,
  );
  const keyboardSamples = challengeBehaviors.reduce(
    (total, behavior) => total + (behavior.keyboard?.keyCount ?? 0),
    0,
  );
  if (pointerSamples + keyboardSamples > 20) score += 6;
  if (pointerSamples > 30) {
    const directions = challengeBehaviors.reduce(
      (total, behavior) => total + (behavior.pointer?.directionChanges ?? 0),
      0,
    );
    if (directions <= 1) score -= 12;
  }
  if (keyboardSamples > 20) {
    const entropy = average(
      challengeBehaviors.map((behavior) => behavior.keyboard?.intervalEntropy ?? 0),
    );
    if (entropy < 0.7) score -= 8;
  }
  score -= Math.min(30, failureCount * 8);
  return { score: clamp(Math.round(score)), confidence };
}

function edgeTrafficRisk(
  edgeVerification: EdgeVerification,
  edge: EdgeContext | undefined,
  expectRawFingerprint: boolean,
): {
  score: number;
  reasons: string[];
} {
  if (edgeVerification.status !== "verified" || !edge) {
    return {
      score: edgeVerification.status === "absent" ? 8 : 30,
      reasons:
        edgeVerification.status === "absent"
          ? ["EDGE_CONTEXT_ABSENT"]
          : ["EDGE_CONTEXT_UNVERIFIED"],
    };
  }
  let score = 0;
  const reasons: string[] = [];
  if (edge.riskHints?.webFetchShape) {
    score += 35;
    reasons.push("WEBFETCH_REQUEST_SHAPE");
  }
  if (edge.riskHints?.headlessHeaderProfile) {
    score += 25;
    reasons.push("HEADLESS_HEADER_PROFILE");
  }
  if (edge.riskHints?.tor) {
    score += 30;
    reasons.push("TOR_EXIT");
  }
  if (edge.riskHints?.proxy) {
    score += 10;
    reasons.push("PROXY_NETWORK");
  }
  if (edge.riskHints?.datacenter) {
    score += 8;
    reasons.push("DATACENTER_NETWORK");
  }
  if ((edge.resourceGraphScore ?? 100) < 20) {
    score += 15;
    reasons.push("RESOURCE_GRAPH_LOW");
  }
  if (expectRawFingerprint && !edge.tls?.ja4) {
    score += 5;
    reasons.push("JA4_MISSING");
  }
  if (expectRawFingerprint && !edge.http?.headerOrderHash) {
    score += 5;
    reasons.push("HEADER_ORDER_MISSING");
  }
  return { score: clamp(score), reasons };
}

function browserIntegrityRisk(input: {
  fingerprintConfidence: number;
  clientContext?: Record<string, unknown> | undefined;
  edge?: EdgeContext | undefined;
  expectRawFingerprint: boolean;
}): { score: number; reasons: string[] } {
  let score = 10;
  const reasons: string[] = [];
  if (input.clientContext?.webdriver === true) {
    score += 45;
    reasons.push("WEBDRIVER_DETECTED");
  }
  if (input.clientContext?.cookiesEnabled === false) {
    score += 20;
    reasons.push("COOKIES_DISABLED");
  }
  if (input.fingerprintConfidence < 0.5) {
    score += 20;
    reasons.push("FINGERPRINT_LOW_CONFIDENCE");
  }
  if (input.expectRawFingerprint && !input.edge?.tls?.ja4) {
    score += 5;
    reasons.push("NO_TLS_FINGERPRINT");
  }
  if (input.expectRawFingerprint && !input.edge?.http?.headerOrderHash) {
    score += 5;
    reasons.push("NO_HEADER_ORDER");
  }
  return { score: clamp(score), reasons };
}

function bandFromRisk(risk: number): number {
  if (risk < 12) return 1;
  if (risk < 25) return 2;
  if (risk < 38) return 3;
  if (risk < 50) return 4;
  if (risk < 63) return 5;
  if (risk < 75) return 6;
  if (risk < 88) return 7;
  return 8;
}

function decisionFromRisk(
  config: V5Config,
  risk: number,
  protectedAction: boolean,
  forceChallenge: boolean,
): V5Decision {
  if (forceChallenge || risk >= config.challengeThreshold || (protectedAction && risk >= 20)) {
    return "challenge";
  }
  if (risk >= config.observeThreshold) {
    return "observe";
  }
  return "allow";
}

export function assessV5(input: {
  config: V5Config;
  baseRisk: RiskAssessment;
  fingerprintConfidence: number;
  clientContext?: Record<string, unknown> | undefined;
  behaviorWindows: BehaviorWindow[];
  edge?: EdgeContext | undefined;
  edgeVerification: EdgeVerification;
  protectedAction: boolean;
  requestRisk?: string | undefined;
}): V5AssessmentResult {
  const bns = scoreBehaviorNaturalness(input.behaviorWindows);
  const ctms = scoreTrajectoryMatch(input.behaviorWindows, []);
  const cacs = scoreChallengeConsistency([]);
  const expectRawFingerprint = !input.config.shieldRequired;
  const edge = edgeTrafficRisk(
    input.edgeVerification,
    input.edge,
    expectRawFingerprint,
  );
  const browser = browserIntegrityRisk({
    fingerprintConfidence: input.fingerprintConfidence,
    clientContext: input.clientContext,
    edge: input.edge,
    expectRawFingerprint,
  });
  const trafficRisk = clamp(
    Math.max(
      input.baseRisk.signals.automation,
      edge.score,
    ) * 0.7 +
      input.baseRisk.signals.automation * 0.3,
  );
  const reputationRisk = clamp(input.baseRisk.signals.reputation * 4);
  const embeddingRisk = clamp(input.baseRisk.signals.embedding * 8);
  const interactionTrust = bns.score * 0.55 + ctms.score * 0.45;
  const riskScore = clamp(
    trafficRisk * 0.25 +
      browser.score * 0.2 +
      (100 - interactionTrust) * 0.2 +
      (100 - cacs.score) * 0.15 +
      reputationRisk * 0.1 +
      embeddingRisk * 0.1,
  );
  const trustScore = clamp(100 - riskScore);
  const band = bandFromRisk(riskScore);
  const forceChallenge =
    input.requestRisk === "critical" ||
    input.requestRisk === "high" ||
    input.edge?.riskHints?.webFetchShape === true;
  const decision = decisionFromRisk(
    input.config,
    riskScore,
    input.protectedAction,
    forceChallenge,
  );
  const minimumSteps = input.config.minChallengeSteps;
  const recommendedSteps = Math.max(
    ...(decision === "challenge" ? [minimumSteps] : [1]),
    Math.min(input.config.maxChallengeSteps, band),
  );
  const reasonCodes = [
    ...new Set([
      ...input.baseRisk.reasons,
      ...edge.reasons,
      ...browser.reasons,
      ...(bns.score < 40 ? ["BNS_LOW"] : []),
      ...(ctms.score < 40 ? ["TRAJECTORY_LOW"] : []),
      ...(cacs.score < 40 ? ["CHALLENGE_CONSISTENCY_LOW"] : []),
    ]),
  ];
  return {
    decision,
    riskScore: Math.round(riskScore * 10) / 10,
    trustScore: Math.round(trustScore * 10) / 10,
    band,
    minimumSteps,
    recommendedSteps,
    scores: {
      behaviorNaturalness: bns.score,
      challengeConsistency: cacs.score,
      trajectoryMatch: ctms.score,
      confidence: Math.min(bns.confidence, Math.max(ctms.confidence, 0.25)),
    },
    reasonCodes,
    edgeVerification: input.edgeVerification,
  };
}

export function assessAfterChallenge(input: {
  config: V5Config;
  initialRisk: number;
  behaviorWindows: BehaviorWindow[];
  challengeBehaviors: ChallengeBehaviorEvidence[];
  failureCount: number;
}): V5PostChallengeResult {
  const bns = scoreBehaviorNaturalness(input.behaviorWindows);
  const ctms = scoreTrajectoryMatch(input.behaviorWindows, input.challengeBehaviors);
  const cacs = scoreChallengeConsistency(
    input.challengeBehaviors,
    input.failureCount,
  );
  const confidence = Math.min(
    bns.confidence,
    Math.max(ctms.confidence, cacs.confidence, 0.15),
  );
  const interactionTrust = bns.score * 0.55 + ctms.score * 0.45;
  const postRisk = clamp(
    input.initialRisk * 0.45 +
      (100 - interactionTrust) * 0.35 +
      (100 - cacs.score) * 0.2 +
      input.failureCount * 6,
  );
  const trustScore = clamp(100 - postRisk);
  const reasonCodes = [
    ...(bns.score < 35 ? ["BNS_LOW"] : []),
    ...(ctms.score < 35 ? ["TRAJECTORY_MISMATCH"] : []),
    ...(cacs.score < 35 ? ["CHALLENGE_INCONSISTENT"] : []),
    ...(confidence < 0.35 ? ["CONFIDENCE_LOW"] : []),
    ...(input.failureCount > 0 ? ["CHALLENGE_FAILED"] : []),
  ];
  const lowEvidence =
    input.challengeBehaviors.length === 0 ||
    confidence < 0.35 ||
    cacs.score < 35 ||
    ctms.score < 35;
  const shouldBan =
    input.config.banEnabled &&
    trustScore < input.config.banTrustThreshold &&
    (input.failureCount > 0 || lowEvidence);
  return {
    decision: shouldBan
      ? "blocked"
      : trustScore >= input.config.allowTrustThreshold
        ? "allow"
        : "challenge",
    riskScore: Math.round(postRisk * 10) / 10,
    trustScore: Math.round(trustScore * 10) / 10,
    scores: {
      behaviorNaturalness: bns.score,
      challengeConsistency: cacs.score,
      trajectoryMatch: ctms.score,
      confidence,
    },
    reasonCodes: [...new Set(reasonCodes)],
    shouldBan,
  };
}

export function banDurationSeconds(config: V5Config, offenseLevel: number): number {
  const index = clamp(offenseLevel - 1, 0, config.banLadderSeconds.length - 1);
  return config.banLadderSeconds[Math.floor(index)] ?? config.banLadderSeconds.at(-1) ?? 1_800;
}
