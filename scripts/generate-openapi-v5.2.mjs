import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const sourcePath = resolve(root, "public/openapi.v5.1.json");
const targetPath = resolve(root, "public/openapi.v5.2.json");
const spec = JSON.parse(await readFile(sourcePath, "utf8"));

spec.info.version = "5.2.0";
spec.info.description =
  "Production-operable single-node v5 API. API v5.2 accepts both 5.1 and 5.2 request headers during migration, persists challenge snapshots and one-time token consumption in SQLite, and adds per-site off/shadow/challenge/enforce rollout plus authenticated shadow metrics. BNS/CACS/CTMS remain uncalibrated heuristic-v0 signals. Public traffic still passes through the Cloudflare-only HK2 shield.";
spec.info["x-status"] = "production-operable-shadow-ready";
spec.info["x-model-status"] = "heuristic-v0-uncalibrated";

const schemas = spec.components.schemas;
spec.components.parameters.ApiVersion.description =
  "Required API version. v5.2 is current; v5.1 remains accepted during migration.";
spec.components.parameters.ApiVersion.schema = {
  type: "string",
  enum: ["5.2", "5.1"],
};
spec.components.responses.ApiVersionRequired.description =
  "Caller must upgrade to API v5.2";
schemas.RolloutMode = {
  type: "string",
  enum: ["off", "shadow", "challenge", "enforce"],
};
schemas.RolloutPolicy = {
  type: "object",
  required: ["default", "bySite"],
  properties: {
    default: { $ref: "#/components/schemas/RolloutMode" },
    bySite: {
      type: "object",
      additionalProperties: { $ref: "#/components/schemas/RolloutMode" },
    },
  },
};
schemas.RolloutDescriptor = {
  type: "object",
  required: ["mode", "shadow", "enforced"],
  properties: {
    mode: { $ref: "#/components/schemas/RolloutMode" },
    shadow: { type: "boolean" },
    enforced: { type: "boolean" },
  },
};

const meta = schemas.MetaResponse;
meta.required.push(
  "supportedApiVersions",
  "rollout",
  "productionStage",
  "modelStatus",
  "calibrationStatus",
);
meta.properties.apiVersion.const = "5.2";
meta.properties.apiMinor.const = 2;
meta.properties.supportedApiVersions = {
  type: "array",
  minItems: 2,
  uniqueItems: true,
  items: { type: "string", enum: ["5.1", "5.2"] },
};
meta.properties.rollout = { $ref: "#/components/schemas/RolloutPolicy" };
meta.properties.productionStage = {
  type: "string",
  const: "production-operable-shadow-ready",
};
meta.properties.modelStatus = { type: "string", const: "heuristic-v0" };
meta.properties.calibrationStatus = {
  type: "string",
  const: "uncalibrated",
};

const create = schemas.CreateSessionResponse;
create.required.unshift("apiVersion");
create.properties.apiVersion = { type: "string", const: "5.2" };
create.properties.policy.required.push("rolloutMode");
create.properties.policy.properties.rolloutMode = {
  $ref: "#/components/schemas/RolloutMode",
};

const assess = schemas.AssessResponse;
assess.required.push("observedDecision", "rollout");
assess.properties.apiVersion.const = "5.2";
assess.properties.observedDecision = {
  $ref: "#/components/schemas/Decision",
};
assess.properties.rollout = {
  $ref: "#/components/schemas/RolloutDescriptor",
};

schemas.MetricsSummaryRequest = {
  type: "object",
  required: ["siteKey"],
  properties: {
    siteKey: { type: "string", minLength: 3, maxLength: 128 },
    since: { type: "string", format: "date-time" },
    until: { type: "string", format: "date-time" },
  },
};
schemas.MetricsBreakdown = {
  type: "object",
  additionalProperties: { type: "integer", minimum: 0 },
};
schemas.MetricsSummaryResponse = {
  type: "object",
  required: [
    "apiVersion",
    "siteKey",
    "window",
    "rolloutMode",
    "total",
    "observedDecisions",
    "effectiveDecisions",
    "rolloutModes",
    "challenges",
    "averages",
  ],
  properties: {
    apiVersion: { type: "string", const: "5.2" },
    siteKey: { type: "string" },
    window: {
      type: "object",
      required: ["from", "to"],
      properties: {
        from: { type: "string", format: "date-time" },
        to: { type: "string", format: "date-time" },
      },
    },
    rolloutMode: { $ref: "#/components/schemas/RolloutMode" },
    total: { type: "integer", minimum: 0 },
    observedDecisions: { $ref: "#/components/schemas/MetricsBreakdown" },
    effectiveDecisions: { $ref: "#/components/schemas/MetricsBreakdown" },
    rolloutModes: { $ref: "#/components/schemas/MetricsBreakdown" },
    challenges: { type: "integer", minimum: 0 },
    averages: {
      type: "object",
      required: ["riskScore", "trustScore", "bns", "cacs", "ctms", "confidence"],
      properties: {
        riskScore: { type: "number", minimum: 0, maximum: 100 },
        trustScore: { type: "number", minimum: 0, maximum: 100 },
        bns: { type: "number", minimum: 0, maximum: 100 },
        cacs: { type: "number", minimum: 0, maximum: 100 },
        ctms: { type: "number", minimum: 0, maximum: 100 },
        confidence: { type: "number", minimum: 0, maximum: 1 },
      },
    },
  },
};
schemas.ReadinessResponse = {
  type: "object",
  required: ["status", "database", "rolloutDefault"],
  properties: {
    status: { type: "string", const: "ready" },
    database: { type: "string", const: "ok" },
    rolloutDefault: { $ref: "#/components/schemas/RolloutMode" },
  },
};

spec.paths["/v5/readyz"] = {
  get: {
    operationId: "v5Readiness",
    summary: "Check v5 store readiness",
    responses: {
      200: {
        description: "SQLite-backed v5 state is ready",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ReadinessResponse" },
          },
        },
      },
      503: {
        description: "v5 state is unavailable",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
    },
  },
};

spec.paths["/v5/metrics/summary"] = {
  post: {
    operationId: "v5MetricsSummary",
    summary: "Summarize shadow rollout decisions for a site",
    parameters: [
      {
        name: "X-OC-Site-Secret",
        in: "header",
        required: true,
        schema: { type: "string" },
      },
    ],
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/MetricsSummaryRequest" },
        },
      },
    },
    responses: {
      200: {
        description: "Decision and score distribution",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/MetricsSummaryResponse" },
          },
        },
      },
      400: {
        description: "Invalid metrics window",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
      401: {
        description: "Invalid site secret",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
    },
  },
};

let serialized = JSON.stringify(spec, null, 2);
serialized = serialized
  .replaceAll('"const": "5.1"', '"const": "5.2"')
  .replaceAll('"required_version": "5.1"', '"required_version": "5.2"')
  .replaceAll("X-Oxygen-Challenge-API-Version: 5.1", "X-Oxygen-Challenge-API-Version: 5.2")
  .replaceAll("API version 5.1", "API version 5.2")
  .replaceAll("minor version 5.1", "minor version 5.2")
  .replaceAll("Caller must upgrade to API v5.1", "Caller must upgrade to API v5.2");
await writeFile(targetPath, `${serialized}\n`, "utf8");
console.log(JSON.stringify({ generated: targetPath, paths: Object.keys(spec.paths).length }));
