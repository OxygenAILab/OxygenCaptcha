import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { ChallengeSessionSnapshot } from "../challenge.js";
import type { BehaviorWindow, V5RolloutMode } from "../types.js";
import type { EdgeVerification } from "./edge.js";

export type V5SessionRecord = {
  id: string;
  siteKey: string;
  action: string;
  origin: string;
  fingerprintId: string;
  fingerprintConfidence: number;
  data: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  status: "active" | "challenged" | "verified" | "blocked" | "expired";
};

export type V5AssessmentRecord = {
  id: string;
  sessionId: string;
  challengeSessionId?: string;
  decision: string;
  observedDecision: string;
  effectiveDecision: string;
  rolloutMode: string;
  apiVersion: string;
  riskScore: number;
  trustScore: number;
  bns: number;
  cacs: number;
  ctms: number;
  confidence: number;
  policyVersion: string;
  reasonCodes: string[];
  edgeVerification: EdgeVerification;
  createdAt: number;
  expiresAt: number;
  data: Record<string, unknown>;
};

export type V5BanRecord = {
  fingerprintHash: string;
  ipHash: string;
  offenseLevel: number;
  reasonCodes: string[];
  policyVersion: string;
  incidentId: string;
  startsAt: number;
  expiresAt: number;
};

export type V5IncidentRecord = {
  id: string;
  sessionId?: string;
  fingerprintHash?: string;
  ipHash?: string;
  status: "observing" | "challenge_required" | "blocked" | "appealed" | "released" | "expired";
  reasonCodes: string[];
  createdAt: number;
  expiresAt?: number;
  data: Record<string, unknown>;
};

type SessionRow = {
  id: string;
  site_key: string;
  action: string;
  origin: string;
  fingerprint_id: string;
  fingerprint_confidence: number;
  data: string;
  created_at: number;
  expires_at: number;
  status: V5SessionRecord["status"];
};

type AssessmentRow = {
  id: string;
  session_id: string;
  challenge_session_id: string | null;
  decision: string;
  observed_decision: string;
  effective_decision: string;
  rollout_mode: string;
  api_version: string;
  risk_score: number;
  trust_score: number;
  bns: number;
  cacs: number;
  ctms: number;
  confidence: number;
  policy_version: string;
  reason_codes: string;
  edge_verification: string;
  created_at: number;
  expires_at: number;
  data: string;
};

type BanRow = {
  fingerprint_hash: string;
  ip_hash: string;
  offense_level: number;
  reason_codes: string;
  policy_version: string;
  incident_id: string;
  starts_at: number;
  expires_at: number;
};

type IncidentRow = {
  id: string;
  session_id: string | null;
  fingerprint_hash: string | null;
  ip_hash: string | null;
  status: V5IncidentRecord["status"];
  reason_codes: string;
  created_at: number;
  expires_at: number | null;
  data: string;
};

export type V5MetricsSummary = {
  total: number;
  observedDecisions: Record<string, number>;
  effectiveDecisions: Record<string, number>;
  rolloutModes: Record<string, number>;
  challenges: number;
  averages: {
    riskScore: number;
    trustScore: number;
    bns: number;
    cacs: number;
    ctms: number;
    confidence: number;
  };
};

export type V5RolloutOverrideRecord = {
  siteKey: string;
  mode: V5RolloutMode;
  updatedAt: number;
  updatedBy: string;
  reason: string;
  expiresAt: number;
};

export type V5RolloutEventRecord = {
  id: string;
  siteKey: string;
  previousMode: V5RolloutMode;
  mode: V5RolloutMode | "environment";
  actor: string;
  reason: string;
  createdAt: number;
  expiresAt?: number;
};

export class V5Store {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec("PRAGMA synchronous=NORMAL");
    this.db.exec("PRAGMA foreign_keys=ON");
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS v5_sessions (
        id TEXT PRIMARY KEY,
        site_key TEXT NOT NULL,
        action TEXT NOT NULL,
        origin TEXT NOT NULL,
        fingerprint_id TEXT NOT NULL,
        fingerprint_confidence REAL NOT NULL,
        data TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS v5_sessions_expires_idx ON v5_sessions(expires_at);

      CREATE TABLE IF NOT EXISTS v5_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        window_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(session_id, sequence),
        FOREIGN KEY(session_id) REFERENCES v5_sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS v5_assessments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        challenge_session_id TEXT UNIQUE,
        decision TEXT NOT NULL,
        observed_decision TEXT NOT NULL,
        effective_decision TEXT NOT NULL,
        rollout_mode TEXT NOT NULL,
        api_version TEXT NOT NULL,
        risk_score REAL NOT NULL,
        trust_score REAL NOT NULL,
        bns REAL NOT NULL,
        cacs REAL NOT NULL,
        ctms REAL NOT NULL,
        confidence REAL NOT NULL,
        policy_version TEXT NOT NULL,
        reason_codes TEXT NOT NULL,
        edge_verification TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        data TEXT NOT NULL,
        FOREIGN KEY(session_id) REFERENCES v5_sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS v5_assessments_challenge_idx ON v5_assessments(challenge_session_id);

      CREATE TABLE IF NOT EXISTS v5_tokens (
        jti TEXT PRIMARY KEY,
        assessment_id TEXT NOT NULL,
        site_key TEXT NOT NULL,
        action TEXT NOT NULL,
        metadata TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS v5_incidents (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        fingerprint_hash TEXT,
        ip_hash TEXT,
        status TEXT NOT NULL,
        reason_codes TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v5_bans (
        fingerprint_hash TEXT PRIMARY KEY,
        ip_hash TEXT NOT NULL,
        offense_level INTEGER NOT NULL,
        reason_codes TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        incident_id TEXT NOT NULL,
        starts_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS v5_bans_ip_idx ON v5_bans(ip_hash);
      CREATE INDEX IF NOT EXISTS v5_bans_expires_idx ON v5_bans(expires_at);

      CREATE TABLE IF NOT EXISTS v5_edge_nonces (
        key_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY(key_id, nonce)
      );

      CREATE TABLE IF NOT EXISTS v5_appeals (
        id TEXT PRIMARY KEY,
        incident_id TEXT NOT NULL,
        email TEXT,
        message TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS v5_challenge_snapshots (
        session_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS v5_challenge_snapshots_expires_idx
        ON v5_challenge_snapshots(expires_at);

      CREATE TABLE IF NOT EXISTS v5_challenge_index (
        challenge_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS v5_challenge_index_session_idx
        ON v5_challenge_index(session_id);
      CREATE INDEX IF NOT EXISTS v5_challenge_index_expires_idx
        ON v5_challenge_index(expires_at);

      CREATE TABLE IF NOT EXISTS v5_legacy_token_consumptions (
        jti TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS v5_legacy_token_consumptions_expires_idx
        ON v5_legacy_token_consumptions(expires_at);
      CREATE TABLE IF NOT EXISTS v5_rollout_overrides (
        site_key TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        reason TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS v5_rollout_overrides_expires_idx
        ON v5_rollout_overrides(expires_at);
      CREATE TABLE IF NOT EXISTS v5_rollout_events (
        id TEXT PRIMARY KEY,
        site_key TEXT NOT NULL,
        previous_mode TEXT NOT NULL,
        mode TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS v5_rollout_events_site_idx
        ON v5_rollout_events(site_key, created_at);
      CREATE INDEX IF NOT EXISTS v5_assessments_session_idx
        ON v5_assessments(session_id);
      CREATE INDEX IF NOT EXISTS v5_assessments_expires_idx
        ON v5_assessments(expires_at);
      CREATE INDEX IF NOT EXISTS v5_incidents_created_idx
        ON v5_incidents(created_at);
      CREATE INDEX IF NOT EXISTS v5_appeals_created_idx
        ON v5_appeals(created_at);
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.ensureColumn(
        "v5_assessments",
        "observed_decision",
        "TEXT NOT NULL DEFAULT 'allow'",
      );
      this.ensureColumn(
        "v5_assessments",
        "effective_decision",
        "TEXT NOT NULL DEFAULT 'allow'",
      );
      this.ensureColumn(
        "v5_assessments",
        "rollout_mode",
        "TEXT NOT NULL DEFAULT 'enforce'",
      );
      this.ensureColumn(
        "v5_assessments",
        "api_version",
        "TEXT NOT NULL DEFAULT '5.1'",
      );
      this.db.exec(`
        UPDATE v5_assessments
        SET observed_decision = decision,
            effective_decision = decision
        WHERE api_version = '5.1'
          AND observed_decision = 'allow'
          AND effective_decision = 'allow'
      `);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  createSession(record: V5SessionRecord): void {
    this.statement(
      "createSession",
      `INSERT INTO v5_sessions
       (id, site_key, action, origin, fingerprint_id, fingerprint_confidence, data, created_at, expires_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.siteKey,
      record.action,
      record.origin,
      record.fingerprintId,
      record.fingerprintConfidence,
      JSON.stringify(record.data),
      record.createdAt,
      record.expiresAt,
      record.status,
    );
  }

  getSession(id: string): V5SessionRecord | undefined {
    const row = this.statement(
      "getSession",
      `SELECT * FROM v5_sessions WHERE id = ?`,
    ).get(id) as SessionRow | undefined;
    return row ? this.mapSession(row) : undefined;
  }

  updateSession(
    id: string,
    patch: {
      data?: Record<string, unknown>;
      status?: V5SessionRecord["status"];
      expiresAt?: number;
    },
  ): void {
    const current = this.getSession(id);
    if (!current) {
      return;
    }
    this.statement(
      "updateSession",
      `UPDATE v5_sessions SET data = ?, status = ?, expires_at = ? WHERE id = ?`,
    ).run(
      JSON.stringify(patch.data ?? current.data),
      patch.status ?? current.status,
      patch.expiresAt ?? current.expiresAt,
      id,
    );
  }

  addTelemetry(
    sessionId: string,
    sequence: number,
    window: BehaviorWindow,
    createdAt = Date.now(),
  ): { accepted: boolean; nextSequence: number } {
    const result = this.statement(
      "addTelemetry",
      `INSERT OR IGNORE INTO v5_telemetry
       (session_id, sequence, window_json, created_at) VALUES (?, ?, ?, ?)`,
    ).run(sessionId, sequence, JSON.stringify(window), createdAt);
    const latest = this.statement(
      "latestTelemetrySequence",
      `SELECT COALESCE(MAX(sequence), -1) AS sequence
       FROM v5_telemetry WHERE session_id = ?`,
    ).get(sessionId) as { sequence: number };
    return {
      accepted: result.changes > 0,
      nextSequence: latest.sequence + 1,
    };
  }

  listTelemetry(sessionId: string, limit = 8): BehaviorWindow[] {
    const rows = this.statement(
      "listTelemetry",
      `SELECT window_json FROM v5_telemetry
       WHERE session_id = ? ORDER BY sequence DESC LIMIT ?`,
    ).all(sessionId, limit) as Array<{ window_json: string }>;
    return rows.reverse().map((row) => JSON.parse(row.window_json) as BehaviorWindow);
  }

  createAssessment(record: V5AssessmentRecord): void {
    this.statement(
      "createAssessment",
      `INSERT INTO v5_assessments
       (id, session_id, challenge_session_id, decision, observed_decision,
        effective_decision, rollout_mode, api_version, risk_score, trust_score,
        bns, cacs, ctms, confidence, policy_version, reason_codes,
        edge_verification, created_at, expires_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.sessionId,
      record.challengeSessionId ?? null,
      record.decision,
      record.observedDecision,
      record.effectiveDecision,
      record.rolloutMode,
      record.apiVersion,
      record.riskScore,
      record.trustScore,
      record.bns,
      record.cacs,
      record.ctms,
      record.confidence,
      record.policyVersion,
      JSON.stringify(record.reasonCodes),
      JSON.stringify(record.edgeVerification),
      record.createdAt,
      record.expiresAt,
      JSON.stringify(record.data),
    );
  }

  getAssessment(id: string): V5AssessmentRecord | undefined {
    const row = this.statement(
      "getAssessment",
      `SELECT * FROM v5_assessments WHERE id = ?`,
    ).get(id) as AssessmentRow | undefined;
    return row ? this.mapAssessment(row) : undefined;
  }

  getAssessmentByChallengeSession(challengeSessionId: string): V5AssessmentRecord | undefined {
    const row = this.statement(
      "getAssessmentByChallengeSession",
      `SELECT * FROM v5_assessments WHERE challenge_session_id = ?`,
    ).get(challengeSessionId) as AssessmentRow | undefined;
    return row ? this.mapAssessment(row) : undefined;
  }

  updateAssessment(
    id: string,
    patch: Partial<
      Pick<
        V5AssessmentRecord,
        | "decision"
        | "observedDecision"
        | "effectiveDecision"
        | "rolloutMode"
        | "apiVersion"
        | "riskScore"
        | "trustScore"
        | "bns"
        | "cacs"
        | "ctms"
        | "confidence"
        | "reasonCodes"
        | "data"
        | "expiresAt"
        | "challengeSessionId"
      >
    >,
  ): void {
    const current = this.getAssessment(id);
    if (!current) {
      return;
    }
    this.statement(
      "updateAssessment",
      `UPDATE v5_assessments SET decision = ?, observed_decision = ?,
       effective_decision = ?, rollout_mode = ?, api_version = ?,
       risk_score = ?, trust_score = ?, bns = ?, cacs = ?, ctms = ?,
       confidence = ?, reason_codes = ?, expires_at = ?, data = ?,
       challenge_session_id = ? WHERE id = ?`,
    ).run(
      patch.decision ?? current.decision,
      patch.observedDecision ?? current.observedDecision,
      patch.effectiveDecision ?? current.effectiveDecision,
      patch.rolloutMode ?? current.rolloutMode,
      patch.apiVersion ?? current.apiVersion,
      patch.riskScore ?? current.riskScore,
      patch.trustScore ?? current.trustScore,
      patch.bns ?? current.bns,
      patch.cacs ?? current.cacs,
      patch.ctms ?? current.ctms,
      patch.confidence ?? current.confidence,
      JSON.stringify(patch.reasonCodes ?? current.reasonCodes),
      patch.expiresAt ?? current.expiresAt,
      JSON.stringify(patch.data ?? current.data),
      patch.challengeSessionId ?? current.challengeSessionId ?? null,
      id,
    );
  }

  registerToken(input: {
    jti: string;
    assessmentId: string;
    siteKey: string;
    action: string;
    metadata: Record<string, unknown>;
    expiresAt: number;
  }): void {
    this.statement(
      "registerToken",
      `INSERT OR REPLACE INTO v5_tokens
       (jti, assessment_id, site_key, action, metadata, expires_at, consumed)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      input.jti,
      input.assessmentId,
      input.siteKey,
      input.action,
      JSON.stringify(input.metadata),
      input.expiresAt,
    );
  }

  getToken(jti: string):
    | {
        jti: string;
        assessmentId: string;
        siteKey: string;
        action: string;
        metadata: Record<string, unknown>;
        expiresAt: number;
        consumed: boolean;
      }
    | undefined {
    const row = this.statement(
      "getToken",
      `SELECT * FROM v5_tokens WHERE jti = ?`,
    ).get(jti) as
      | {
          jti: string;
          assessment_id: string;
          site_key: string;
          action: string;
          metadata: string;
          expires_at: number;
          consumed: number;
        }
      | undefined;
    return row
      ? {
          jti: row.jti,
          assessmentId: row.assessment_id,
          siteKey: row.site_key,
          action: row.action,
          metadata: JSON.parse(row.metadata) as Record<string, unknown>,
          expiresAt: row.expires_at,
          consumed: row.consumed === 1,
        }
      : undefined;
  }

  consumeToken(jti: string): boolean {
    return (
      this.statement(
        "consumeToken",
        `UPDATE v5_tokens SET consumed = 1 WHERE jti = ? AND consumed = 0`,
      ).run(jti).changes > 0
    );
  }

  revokeToken(jti: string): void {
    this.statement("revokeToken", `DELETE FROM v5_tokens WHERE jti = ?`).run(jti);
  }

  consumeEdgeNonce(keyId: string, nonce: string, expiresAt: number): boolean {
    this.statement(
      "cleanupEdgeNonces",
      `DELETE FROM v5_edge_nonces WHERE expires_at <= ?`,
    ).run(Date.now());
    return (
      this.statement(
        "consumeEdgeNonce",
        `INSERT OR IGNORE INTO v5_edge_nonces (key_id, nonce, expires_at) VALUES (?, ?, ?)`,
      ).run(keyId, nonce, expiresAt).changes > 0
    );
  }

  consumeLegacyToken(jti: string, expiresAt: number): boolean {
    this.statement(
      "cleanupLegacyTokens",
      `DELETE FROM v5_legacy_token_consumptions WHERE expires_at <= ?`,
    ).run(Date.now());
    return (
      this.statement(
        "consumeLegacyToken",
        `INSERT OR IGNORE INTO v5_legacy_token_consumptions (jti, expires_at)
         VALUES (?, ?)`,
      ).run(jti, expiresAt).changes > 0
    );
  }

  saveChallengeSnapshot(
    sessionId: string,
    challengeIds: string[],
    snapshot: ChallengeSessionSnapshot,
    expiresAt: number,
  ): void {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.statement(
        "saveChallengeSnapshot",
        `INSERT INTO v5_challenge_snapshots
         (session_id, snapshot_json, expires_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           snapshot_json = excluded.snapshot_json,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      ).run(sessionId, JSON.stringify(snapshot), expiresAt, now);
      this.statement(
        "deleteChallengeIndexBySession",
        `DELETE FROM v5_challenge_index WHERE session_id = ?`,
      ).run(sessionId);
      for (const challengeId of [...new Set(challengeIds)]) {
        this.statement(
          "saveChallengeIndex",
          `INSERT INTO v5_challenge_index
           (challenge_id, session_id, expires_at) VALUES (?, ?, ?)
           ON CONFLICT(challenge_id) DO UPDATE SET
             session_id = excluded.session_id,
             expires_at = excluded.expires_at`,
        ).run(challengeId, sessionId, expiresAt);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getChallengeSnapshotByChallengeId(
    challengeId: string,
  ): ChallengeSessionSnapshot | undefined {
    const row = this.statement(
      "getChallengeSnapshotByChallengeId",
      `SELECT s.session_id, s.snapshot_json
       FROM v5_challenge_index i
       JOIN v5_challenge_snapshots s ON s.session_id = i.session_id
       WHERE i.challenge_id = ? AND i.expires_at > ?`,
    ).get(challengeId, Date.now()) as
      | { session_id: string; snapshot_json: string }
      | undefined;
    return row
      ? (JSON.parse(row.snapshot_json) as ChallengeSessionSnapshot)
      : undefined;
  }

  getChallengeSnapshotBySessionId(
    sessionId: string,
  ): ChallengeSessionSnapshot | undefined {
    const row = this.statement(
      "getChallengeSnapshotBySessionId",
      `SELECT snapshot_json FROM v5_challenge_snapshots
       WHERE session_id = ? AND expires_at > ?`,
    ).get(sessionId, Date.now()) as { snapshot_json: string } | undefined;
    return row
      ? (JSON.parse(row.snapshot_json) as ChallengeSessionSnapshot)
      : undefined;
  }

  deleteChallengeSnapshot(sessionId: string): void {
    this.statement(
      "deleteChallengeSnapshot",
      `DELETE FROM v5_challenge_snapshots WHERE session_id = ?`,
    ).run(sessionId);
    this.statement(
      "deleteChallengeIndexBySession",
      `DELETE FROM v5_challenge_index WHERE session_id = ?`,
    ).run(sessionId);
  }

  getRolloutOverride(siteKey: string): V5RolloutOverrideRecord | undefined {
    const now = Date.now();
    const row = this.statement(
      "getRolloutOverride",
      `SELECT site_key, mode, updated_at, updated_by, reason, expires_at
       FROM v5_rollout_overrides
       WHERE site_key = ? AND expires_at > ?`,
    ).get(siteKey, now) as
      | {
          site_key: string;
          mode: V5RolloutMode;
          updated_at: number;
          updated_by: string;
          reason: string;
          expires_at: number;
        }
      | undefined;
    if (!row) {
      this.statement(
        "deleteExpiredRolloutOverride",
        `DELETE FROM v5_rollout_overrides WHERE site_key = ? AND expires_at <= ?`,
      ).run(siteKey, now);
      return undefined;
    }
    return {
      siteKey: row.site_key,
      mode: row.mode,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      reason: row.reason,
      expiresAt: row.expires_at,
    };
  }

  setRolloutOverride(input: {
    siteKey: string;
    previousMode: V5RolloutMode;
    mode: V5RolloutMode;
    actor: string;
    reason: string;
    expiresAt: number;
  }): V5RolloutOverrideRecord {
    const now = Date.now();
    const eventId = `ore_${randomUUID()}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.statement(
        "upsertRolloutOverride",
        `INSERT INTO v5_rollout_overrides
         (site_key, mode, updated_at, updated_by, reason, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(site_key) DO UPDATE SET
           mode = excluded.mode,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by,
           reason = excluded.reason,
           expires_at = excluded.expires_at`,
      ).run(
        input.siteKey,
        input.mode,
        now,
        input.actor,
        input.reason,
        input.expiresAt,
      );
      this.statement(
        "createRolloutEvent",
        `INSERT INTO v5_rollout_events
         (id, site_key, previous_mode, mode, actor, reason, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        eventId,
        input.siteKey,
        input.previousMode,
        input.mode,
        input.actor,
        input.reason,
        now,
        now + 365 * 86_400_000,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return {
      siteKey: input.siteKey,
      mode: input.mode,
      updatedAt: now,
      updatedBy: input.actor,
      reason: input.reason,
      expiresAt: input.expiresAt,
    };
  }

  clearRolloutOverride(input: {
    siteKey: string;
    previousMode: V5RolloutMode;
    actor: string;
    reason: string;
  }): void {
    const now = Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.statement(
        "deleteRolloutOverride",
        `DELETE FROM v5_rollout_overrides WHERE site_key = ?`,
      ).run(input.siteKey);
      this.statement(
        "createRolloutEvent",
        `INSERT INTO v5_rollout_events
         (id, site_key, previous_mode, mode, actor, reason, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `ore_${randomUUID()}`,
        input.siteKey,
        input.previousMode,
        "environment",
        input.actor,
        input.reason,
        now,
        now + 365 * 86_400_000,
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  latestRolloutEvent(siteKey: string): V5RolloutEventRecord | undefined {
    const row = this.statement(
      "latestRolloutEvent",
      `SELECT id, site_key, previous_mode, mode, actor, reason, created_at, expires_at
       FROM v5_rollout_events
       WHERE site_key = ? AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC
       LIMIT 1`,
    ).get(siteKey, Date.now()) as
      | {
          id: string;
          site_key: string;
          previous_mode: V5RolloutMode;
          mode: V5RolloutMode | "environment";
          actor: string;
          reason: string;
          created_at: number;
          expires_at: number | null;
        }
      | undefined;
    return row
      ? {
          id: row.id,
          siteKey: row.site_key,
          previousMode: row.previous_mode,
          mode: row.mode,
          actor: row.actor,
          reason: row.reason,
          createdAt: row.created_at,
          ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
        }
      : undefined;
  }

  assessmentMetrics(
    siteKey: string,
    since: number,
    until: number,
  ): V5MetricsSummary {
    const aggregate = this.statement(
      "assessmentMetricsAggregate",
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN a.challenge_session_id IS NOT NULL THEN 1 ELSE 0 END)
                AS challenges,
              AVG(a.risk_score) AS risk_score,
              AVG(a.trust_score) AS trust_score,
              AVG(a.bns) AS bns,
              AVG(a.cacs) AS cacs,
              AVG(a.ctms) AS ctms,
              AVG(a.confidence) AS confidence
       FROM v5_assessments a
       JOIN v5_sessions s ON s.id = a.session_id
       WHERE s.site_key = ? AND a.created_at >= ? AND a.created_at < ?`,
    ).get(siteKey, since, until) as {
      total: number;
      challenges: number | null;
      risk_score: number | null;
      trust_score: number | null;
      bns: number | null;
      cacs: number | null;
      ctms: number | null;
      confidence: number | null;
    };
    const rows = this.statement(
      "assessmentMetricsBreakdown",
      `SELECT a.observed_decision, a.effective_decision, a.rollout_mode,
              COUNT(*) AS count
       FROM v5_assessments a
       JOIN v5_sessions s ON s.id = a.session_id
       WHERE s.site_key = ? AND a.created_at >= ? AND a.created_at < ?
       GROUP BY a.observed_decision, a.effective_decision, a.rollout_mode`,
    ).all(siteKey, since, until) as Array<{
      observed_decision: string;
      effective_decision: string;
      rollout_mode: string;
      count: number;
    }>;
    const observedDecisions: Record<string, number> = {};
    const effectiveDecisions: Record<string, number> = {};
    const rolloutModes: Record<string, number> = {};
    for (const row of rows) {
      observedDecisions[row.observed_decision] =
        (observedDecisions[row.observed_decision] ?? 0) + row.count;
      effectiveDecisions[row.effective_decision] =
        (effectiveDecisions[row.effective_decision] ?? 0) + row.count;
      rolloutModes[row.rollout_mode] =
        (rolloutModes[row.rollout_mode] ?? 0) + row.count;
    }
    return {
      total: aggregate.total,
      observedDecisions,
      effectiveDecisions,
      rolloutModes,
      challenges: aggregate.challenges ?? 0,
      averages: {
        riskScore: aggregate.risk_score ?? 0,
        trustScore: aggregate.trust_score ?? 0,
        bns: aggregate.bns ?? 0,
        cacs: aggregate.cacs ?? 0,
        ctms: aggregate.ctms ?? 0,
        confidence: aggregate.confidence ?? 0,
      },
    };
  }

  ready(): boolean {
    try {
      this.db.exec("BEGIN IMMEDIATE");
      this.db.prepare("SELECT COUNT(*) AS count FROM v5_sessions").get();
      this.db.exec("ROLLBACK");
      return true;
    } catch {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // The original failure is the readiness result.
      }
      return false;
    }
  }

  createIncident(record: V5IncidentRecord): void {
    this.statement(
      "createIncident",
      `INSERT INTO v5_incidents
       (id, session_id, fingerprint_hash, ip_hash, status, reason_codes,
        created_at, expires_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.id,
      record.sessionId ?? null,
      record.fingerprintHash ?? null,
      record.ipHash ?? null,
      record.status,
      JSON.stringify(record.reasonCodes),
      record.createdAt,
      record.expiresAt ?? null,
      JSON.stringify(record.data),
    );
  }

  getIncident(id: string): V5IncidentRecord | undefined {
    const row = this.statement(
      "getIncident",
      `SELECT * FROM v5_incidents WHERE id = ?`,
    ).get(id) as IncidentRow | undefined;
    return row
      ? {
          id: row.id,
          ...(row.session_id ? { sessionId: row.session_id } : {}),
          ...(row.fingerprint_hash ? { fingerprintHash: row.fingerprint_hash } : {}),
          ...(row.ip_hash ? { ipHash: row.ip_hash } : {}),
          status: row.status,
          reasonCodes: JSON.parse(row.reason_codes) as string[],
          createdAt: row.created_at,
          ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
          data: JSON.parse(row.data) as Record<string, unknown>,
        }
      : undefined;
  }

  getActiveBan(fingerprintHash: string, now = Date.now()): V5BanRecord | undefined {
    const row = this.statement(
      "getActiveBan",
      `SELECT * FROM v5_bans WHERE fingerprint_hash = ? AND expires_at > ?`,
    ).get(fingerprintHash, now) as BanRow | undefined;
    return row
      ? {
          fingerprintHash: row.fingerprint_hash,
          ipHash: row.ip_hash,
          offenseLevel: row.offense_level,
          reasonCodes: JSON.parse(row.reason_codes) as string[],
          policyVersion: row.policy_version,
          incidentId: row.incident_id,
          startsAt: row.starts_at,
          expiresAt: row.expires_at,
        }
      : undefined;
  }

  getLastOffenseLevel(fingerprintHash: string): number {
    const row = this.statement(
      "getLastOffenseLevel",
      `SELECT offense_level FROM v5_bans WHERE fingerprint_hash = ?`,
    ).get(fingerprintHash) as { offense_level: number } | undefined;
    return row?.offense_level ?? 0;
  }

  upsertBan(record: V5BanRecord): void {
    this.statement(
      "upsertBan",
      `INSERT INTO v5_bans
       (fingerprint_hash, ip_hash, offense_level, reason_codes, policy_version,
        incident_id, starts_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(fingerprint_hash) DO UPDATE SET
         ip_hash = excluded.ip_hash,
         offense_level = excluded.offense_level,
         reason_codes = excluded.reason_codes,
         policy_version = excluded.policy_version,
         incident_id = excluded.incident_id,
         starts_at = excluded.starts_at,
         expires_at = excluded.expires_at`,
    ).run(
      record.fingerprintHash,
      record.ipHash,
      record.offenseLevel,
      JSON.stringify(record.reasonCodes),
      record.policyVersion,
      record.incidentId,
      record.startsAt,
      record.expiresAt,
    );
  }

  createAppeal(input: {
    id: string;
    incidentId: string;
    email?: string;
    message: string;
    createdAt: number;
  }): void {
    this.statement(
      "createAppeal",
      `INSERT INTO v5_appeals (id, incident_id, email, message, status, created_at)
       VALUES (?, ?, ?, ?, 'received', ?)`,
    ).run(
      input.id,
      input.incidentId,
      input.email ?? null,
      input.message,
      input.createdAt,
    );
  }

  cleanup(now = Date.now()): void {
    this.statement(
      "cleanupSessions",
      `DELETE FROM v5_sessions
       WHERE expires_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM v5_assessments WHERE session_id = v5_sessions.id
         )`,
    ).run(now);
    this.statement("cleanupAssessments", `DELETE FROM v5_assessments WHERE expires_at <= ?`).run(now);
    this.statement(
      "cleanupTelemetry",
      `DELETE FROM v5_telemetry WHERE created_at <= ?`,
    ).run(now - 90_000);
    this.statement("cleanupTokens", `DELETE FROM v5_tokens WHERE expires_at <= ?`).run(now);
    this.statement("cleanupBans", `DELETE FROM v5_bans WHERE expires_at <= ?`).run(now - 180 * 86_400_000);
    this.statement(
      "cleanupChallengeSnapshots",
      `DELETE FROM v5_challenge_snapshots WHERE expires_at <= ?`,
    ).run(now);
    this.statement(
      "cleanupChallengeIndex",
      `DELETE FROM v5_challenge_index WHERE expires_at <= ?`,
    ).run(now);
    this.statement(
      "cleanupLegacyTokens",
      `DELETE FROM v5_legacy_token_consumptions WHERE expires_at <= ?`,
    ).run(now);
    this.statement(
      "cleanupRolloutOverrides",
      `DELETE FROM v5_rollout_overrides WHERE expires_at <= ?`,
    ).run(now);
    this.statement(
      "cleanupRolloutEvents",
      `DELETE FROM v5_rollout_events WHERE expires_at <= ?`,
    ).run(now);
  }

  private ensureColumn(
    table: string,
    column: string,
    definition: string,
  ): boolean {
    const columns = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as Array<{ name: string }>;
    if (columns.some((entry) => entry.name === column)) {
      return false;
    }
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }

  private statement(name: string, sql: string): StatementSync {
    const existing = this.statements.get(name);
    if (existing) {
      return existing;
    }
    const statement = this.db.prepare(sql);
    this.statements.set(name, statement);
    return statement;
  }

  private mapSession(row: SessionRow): V5SessionRecord {
    return {
      id: row.id,
      siteKey: row.site_key,
      action: row.action,
      origin: row.origin,
      fingerprintId: row.fingerprint_id,
      fingerprintConfidence: row.fingerprint_confidence,
      data: JSON.parse(row.data) as Record<string, unknown>,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      status: row.status,
    };
  }

  private mapAssessment(row: AssessmentRow): V5AssessmentRecord {
    return {
      id: row.id,
      sessionId: row.session_id,
      ...(row.challenge_session_id
        ? { challengeSessionId: row.challenge_session_id }
        : {}),
      decision: row.decision,
      observedDecision: row.observed_decision,
      effectiveDecision: row.effective_decision,
      rolloutMode: row.rollout_mode,
      apiVersion: row.api_version,
      riskScore: row.risk_score,
      trustScore: row.trust_score,
      bns: row.bns,
      cacs: row.cacs,
      ctms: row.ctms,
      confidence: row.confidence,
      policyVersion: row.policy_version,
      reasonCodes: JSON.parse(row.reason_codes) as string[],
      edgeVerification: JSON.parse(row.edge_verification) as EdgeVerification,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      data: JSON.parse(row.data) as Record<string, unknown>,
    };
  }
}
