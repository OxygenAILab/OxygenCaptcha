export type SiteConfig = {
  key: string;
  secret: string;
  origins: string[];
  actions: string[];
};

export type AppConfig = {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  publicOrigin: string;
  challengeTtlSeconds: number;
  tokenTtlSeconds: number;
  maxAttempts: number;
  rateLimitMax: number;
  sites: SiteConfig[];
  tokenSeed?: Buffer;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  platformDataFile: string;
  platformDataKey?: Buffer;
  oxygenAccountIssuer?: string;
  oxygenAccountClientId?: string;
  oxygenAccountClientSecret?: string;
  v5?: V5Config;
};

export type V5EdgeKey = {
  nodeId: string;
  publicKey: string;
  status?: "active" | "retired";
  notBefore?: string;
  notAfter?: string;
};

export type V5RolloutMode = "off" | "shadow" | "challenge" | "enforce";

export type V5Config = {
  databaseFile: string;
  publicOrigin: string;
  policyVersion: string;
  sessionTtlSeconds: number;
  auditRetentionDays: number;
  clearanceTtlSeconds: number;
  clearanceSecret: Buffer;
  edgeMaxSkewSeconds: number;
  edgeKeys: Record<string, V5EdgeKey>;
  edgeRequired: boolean;
  shieldRequired: boolean;
  banEnabled: boolean;
  banLadderSeconds: number[];
  testMode: boolean;
  observeThreshold: number;
  challengeThreshold: number;
  allowTrustThreshold: number;
  banTrustThreshold: number;
  minChallengeSteps: number;
  maxChallengeSteps: number;
  rolloutDefault: V5RolloutMode;
  rolloutBySite: Record<string, V5RolloutMode>;
  testChallengeTypes?: ChallengeType[];
};

export type ChallengeType =
  | "inverse_occlusion"
  | "grid_select"
  | "motion_drag"
  | "audio_sequence"
  | "calculation"
  | "key_pointer"
  | "pattern_memory"
  | "count_flash"
  | "market_trade"
  | "human_check"
  | "rotate_align"
  | "semantic_pick"
  | "turnstile"
  | "hand_motion"
  | "speech_wave";

export type RiskLevel = "low" | "medium" | "high" | "critical";
export const RISK_STEPS: Record<RiskLevel, number> = {
  low: 1,
  medium: 4,
  high: 6,
  critical: 8,
};
export const MAX_DWELL_MS = 900_000;
export type AccessibilityNeed =
  | "vision"
  | "motor"
  | "hearing"
  | "speech"
  | "cognitive"
  | "media";

export type EmbedPlacement = "inline" | "modal" | "sidebar" | "fullscreen";

export type EmbedContext = {
  backgroundColor: string;
  width?: number;
  height?: number;
  borderRadius?: number;
  placement?: EmbedPlacement;
};

export type EmbedTheme = {
  mode: "light" | "dark";
  backgroundColor: string;
  foregroundColor: string;
  surfaceColor: string;
  textColor: string;
  mutedTextColor: string;
  borderColor: string;
  shadowColor: string;
  contrastRatio: number;
};

export type ClientContext = {
  timezone: string;
  timezoneOffsetMinutes: number;
  systemLanguage: string;
  languages?: string[];
  selectedLanguage?: string;
  platform?: string;
  hardwareConcurrency?: number;
  deviceMemory?: number;
  touchPoints?: number;
  colorScheme?: "light" | "dark" | "no-preference";
  reducedMotion?: boolean;
  webdriver?: boolean;
  cookiesEnabled?: boolean;
  embed?: EmbedContext;
  screen?: {
    width: number;
    height: number;
    pixelRatio: number;
    colorDepth?: number;
  };
};

export type PointerWindow = {
  sampleCount: number;
  durationMs: number;
  pathLengthPx: number;
  netDisplacementPx: number;
  pathEfficiency: number;
  speedP10: number;
  speedP50: number;
  speedP90: number;
  accelP50: number;
  accelP90: number;
  jerkP90: number;
  curvatureMean: number;
  directionChanges: number;
  pauseCount: number;
  pauseTotalMs: number;
  clickDownP50Ms: number;
  clickDownP90Ms: number;
  coalescedRatio: number;
  pointerTypes: Array<"mouse" | "pen" | "touch">;
};

export type KeyboardWindow = {
  keyCount: number;
  downUpP50Ms: number;
  downUpP90Ms: number;
  flightP10Ms: number;
  flightP50Ms: number;
  flightP90Ms: number;
  intervalEntropy: number;
  overlapRatio: number;
  backspaceRate: number;
  compositionCount: number;
  compositionP50Ms: number;
  pasteRatio: number;
  sampleConfidence: number;
};

export type BehaviorWindow = {
  windowStart: string;
  windowEnd: string;
  pageClass?: string;
  pointer?: Partial<PointerWindow>;
  keyboard?: Partial<KeyboardWindow>;
  visible?: boolean;
  focused?: boolean;
  sampleConfidence: number;
};

export type ChallengeBehaviorEvidence = {
  pointer?: Partial<PointerWindow>;
  keyboard?: Partial<KeyboardWindow>;
  firstActionDelayMs?: number;
  revisionCount?: number;
  sampleConfidence?: number;
};

export type GridState = {
  itemKeys: string[];
  targetKey: string;
  targetName: string;
  targetIndices: number[];
};

export type MotionState = {
  seed: number;
  width: number;
  height: number;
  durationMs: number;
  requiredCoverageMs: number;
  targetRadius: number;
};

export type AudioSequenceState = {
  animals: Array<
    | "cat"
    | "dog"
    | "bird"
    | "monkey"
    | "horse"
    | "snake"
    | "bear"
    | "mouse"
    | "elephant"
    | "seal"
  >;
  answerKey:
    | "cat"
    | "dog"
    | "bird"
    | "monkey"
    | "horse"
    | "snake"
    | "bear"
    | "mouse"
    | "elephant"
    | "seal";
  anchorKey:
    | "cat"
    | "dog"
    | "bird"
    | "monkey"
    | "horse"
    | "snake"
    | "bear"
    | "mouse"
    | "elephant"
    | "seal";
  anchorLabel: string;
  options: Array<{
    key:
      | "cat"
      | "dog"
      | "bird"
      | "monkey"
      | "horse"
      | "snake"
      | "bear"
      | "mouse"
      | "elephant"
      | "seal";
    label: string;
  }>;
};

export type CalculationState = {
  expression: string;
  answer: string;
};

export type KeyPointerState = {
  requiredDistance: number;
  requiredHoldMs: number;
  requiredKey: string;
  requiredKeyLabel: string;
};

export type PatternMemoryState = {
  seed: number;
  sequenceLength: number;
};

export type CountFlashState = {
  seed: number;
  count: number;
  revealMs: number;
};

export type MarketTradeMode = "single" | "target";

export type MarketTradeState = {
  seed: number;
  width: number;
  height: number;
  prices: number[];
  mode: MarketTradeMode;
  sampleMs: number;
  durationMs: number;
  buyBandRatio: number;
  sellBandRatio: number;
  initialCapital?: number;
  targetCapital?: number;
};

export type HumanCheckState = {
  minDwellMs: number;
};

export type RotateAlignState = {
  initialAngle: number;
  tolerance: number;
};

export type SemanticPickState = {
  question: string;
  options: Array<{ key: string; label: string }>;
  answer: string;
};

export type TurnstileState = {
  siteKey: string;
};

export type HandMotionAction =
  | "open"
  | "fist"
  | "peace"
  | "thumb_up"
  | "thumb_down"
  | "point_up"
  | "ok"
  | "call_me"
  | "l_sign"
  | "pinky";

export type HandMotionState = {
  sequence: HandMotionAction[];
  holdMs: number;
};

export type SpeechWaveState = {
  phrase: string;
  targetWords: string[];
  focusWindows: Array<{
    targetWord: string;
    start: number;
    end: number;
  }>;
  focusStart: number;
  focusEnd: number;
  takeCount: number;
};

export type ChallengeEvidence = {
  answer?: string;
  selectedIndices?: number[];
  holdMs?: number;
  distance?: number;
  dwellMs?: number;
  angle?: number;
  turnstilePassed?: boolean;
  coverageMs?: number;
  keyCode?: string;
  handGestures?: Array<{
    action: HandMotionAction;
    durationMs: number;
  }>;
  audioTakes?: number[][][];
  marketTrades?: Array<{
    buyIndex: number;
    sellIndex: number;
  }>;
  point?: {
    x: number;
    y: number;
    elapsedMs: number;
  };
  challengeBehavior?: ChallengeBehaviorEvidence;
};

export type ChallengeState = {
  id: string;
  siteKey: string;
  action: string;
  type: ChallengeType;
  visibleCode?: string;
  decoyCode?: string;
  backgroundColor?: string;
  inverseColor?: string;
  grid?: GridState;
  motion?: MotionState;
  audioSequence?: AudioSequenceState;
  calculation?: CalculationState;
  keyPointer?: KeyPointerState;
  patternMemory?: PatternMemoryState;
  countFlash?: CountFlashState;
  marketTrade?: MarketTradeState;
  humanCheck?: HumanCheckState;
  rotateAlign?: RotateAlignState;
  semanticPick?: SemanticPickState;
  turnstile?: TurnstileState;
  handMotion?: HandMotionState;
  speechWave?: SpeechWaveState;
  sessionId?: string;
  stepIndex?: number;
  totalSteps?: number;
  risk?: RiskLevel;
  preview?: boolean;
  bypass?: boolean;
  accessibilityNeeds?: AccessibilityNeed[];
  embed?: EmbedContext;
  deviceClass?: DeviceClass;
  swapAllowed?: boolean;
  parentOrigin: string | null;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  maxAttempts: number;
  used: boolean;
  accessible: boolean;
};

export type ChallengeReceipt = {
  verified: true;
  token: string;
  assuranceLevel: "A1";
  action: string;
  siteKey: string;
  sessionId: string;
  risk: RiskLevel;
  stepsCompleted: number;
  expiresAt: string;
};

export type ChallengePreviewReceipt = {
  verified: true;
  preview: true;
  action: string;
  siteKey: string;
  type: ChallengeType;
};

export type ChallengeSessionState = {
  id: string;
  siteKey: string;
  action: string;
  parentOrigin: string | null;
  accessible: boolean;
  risk: RiskLevel;
  challengeIds: string[];
  currentStep: number;
  totalSteps: number;
  createdAt: number;
  expiresAt: number;
  completed: boolean;
  testMode: boolean;
  bypass: boolean;
  accessibilityNeeds: AccessibilityNeed[];
  embed?: EmbedContext;
  deviceClass: DeviceClass;
  swapsRemaining: number;
};

export type ChallengeFailure = {
  verified: false;
  code:
    | "INVALID_ANSWER"
    | "INVALID_SELECTION"
    | "INVALID_POINT"
    | "INVALID_GESTURE"
    | "HONEYPOT_TRIGGERED"
    | "ATTEMPTS_EXHAUSTED"
    | "CHALLENGE_EXPIRED"
    | "CHALLENGE_USED"
    | "CHALLENGE_NOT_FOUND"
    | "SWAP_NOT_ALLOWED";
  remainingAttempts?: number;
};

export type DeviceClass = "desktop" | "mobile";
