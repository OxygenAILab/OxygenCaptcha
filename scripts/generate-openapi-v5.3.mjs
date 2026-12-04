import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const sourcePath = resolve(root, "public/openapi.v5.2.json");
const targetPath = resolve(root, "public/openapi.v5.3.json");
const spec = JSON.parse(await readFile(sourcePath, "utf8"));

spec.info.version = "5.3.0";
spec.info.description =
  "Production-operable single-node v5 API with persistent per-site rollout control. API v5.3 accepts v5.1 and v5.2 headers during migration, provides authenticated rollout overrides with expiry and audit events, and keeps BNS/CACS/CTMS as uncalibrated heuristic-v0 signals.";
spec.info["x-status"] = "production-operable-rollout-control";

const schemas = spec.components.schemas;
spec.components.parameters.ApiVersion.description =
  "Required API version. v5.3 is current; v5.1 and v5.2 remain accepted during migration.";
spec.components.parameters.ApiVersion.schema = {
  type: "string",
  enum: ["5.3", "5.2", "5.1"],
};
spec.components.responses.ApiVersionRequired.description =
  "Caller must upgrade to API v5.3";

const meta = schemas.MetaResponse;
meta.properties.apiVersion.const = "5.3";
meta.properties.apiMinor.const = 3;
meta.properties.supportedApiVersions = {
  type: "array",
  minItems: 3,
  uniqueItems: true,
  items: { type: "string", enum: ["5.1", "5.2", "5.3"] },
};
meta.properties.productionStage.const = "production-operable-rollout-control";
meta.properties.rolloutControl = {
  type: "object",
  required: ["auth", "ttlMaxSeconds", "enforceTtlMaxSeconds"],
  properties: {
    auth: { type: "string", const: "site-secret" },
    ttlMaxSeconds: { type: "integer", const: 86_400 },
    enforceTtlMaxSeconds: { type: "integer", const: 3_600 },
  },
};
if (!meta.required.includes("rolloutControl")) {
  meta.required.push("rolloutControl");
}

schemas.CreateSessionResponse.properties.apiVersion.const = "5.3";
schemas.AssessResponse.properties.apiVersion.const = "5.3";

schemas.RolloutSource = {
  type: "string",
  enum: ["environment", "override"],
};
schemas.RolloutOverride = {
  type: "object",
  required: ["siteKey", "mode", "updatedAt", "updatedBy", "reason", "expiresAt"],
  properties: {
    siteKey: { type: "string" },
    mode: { $ref: "#/components/schemas/RolloutMode" },
    updatedAt: { type: "integer", minimum: 0 },
    updatedBy: { type: "string" },
    reason: { type: "string" },
    expiresAt: { type: "integer", minimum: 0 },
  },
};
schemas.RolloutEvent = {
  type: "object",
  required: ["id", "siteKey", "previousMode", "mode", "actor", "reason", "createdAt"],
  properties: {
    id: { type: "string" },
    siteKey: { type: "string" },
    previousMode: { $ref: "#/components/schemas/RolloutMode" },
    mode: { type: "string", enum: ["off", "shadow", "challenge", "enforce", "environment"] },
    actor: { type: "string" },
    reason: { type: "string" },
    createdAt: { type: "integer", minimum: 0 },
    expiresAt: { type: "integer", minimum: 0 },
  },
};
schemas.RolloutStatusResponse = {
  type: "object",
  required: [
    "apiVersion",
    "siteKey",
    "mode",
    "source",
    "environmentMode",
    "override",
    "latestChange",
  ],
  properties: {
    apiVersion: { type: "string", const: "5.3" },
    siteKey: { type: "string" },
    mode: { $ref: "#/components/schemas/RolloutMode" },
    source: { $ref: "#/components/schemas/RolloutSource" },
    environmentMode: { $ref: "#/components/schemas/RolloutMode" },
    override: {
      oneOf: [
        { $ref: "#/components/schemas/RolloutOverride" },
        { type: "null" },
      ],
    },
    latestChange: {
      oneOf: [
        { $ref: "#/components/schemas/RolloutEvent" },
        { type: "null" },
      ],
    },
  },
};
schemas.RolloutUpdateRequest = {
  type: "object",
  required: ["mode", "ttlSeconds", "reason"],
  properties: {
    mode: { $ref: "#/components/schemas/RolloutMode" },
    ttlSeconds: { type: "integer", minimum: 60, maximum: 86_400 },
    reason: { type: "string", minLength: 8, maxLength: 500 },
    confirm: { type: "boolean", default: false },
  },
};
schemas.RolloutResetRequest = {
  type: "object",
  required: ["reason"],
  properties: {
    reason: { type: "string", minLength: 8, maxLength: 500 },
  },
};

const rolloutPath = {
  parameters: [
    {
      name: "siteKey",
      in: "path",
      required: true,
      schema: { type: "string", minLength: 3, maxLength: 128 },
    },
    {
      name: "X-OC-Site-Secret",
      in: "header",
      required: true,
      schema: { type: "string" },
    },
  ],
  get: {
    operationId: "v5GetRollout",
    summary: "Read the effective rollout policy and latest audit event",
    responses: {
      200: {
        description: "Current rollout state",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/RolloutStatusResponse" },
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
  put: {
    operationId: "v5UpdateRollout",
    summary: "Set a temporary rollout override",
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/RolloutUpdateRequest" },
        },
      },
    },
    responses: {
      200: {
        description: "Updated rollout state",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/RolloutStatusResponse" },
          },
        },
      },
      400: {
        description: "Invalid rollout request or enforce TTL",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
      409: {
        description: "Confirmation required",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Error" },
          },
        },
      },
    },
  },
  delete: {
    operationId: "v5ClearRollout",
    summary: "Remove the override and restore the environment default",
    requestBody: {
      required: true,
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/RolloutResetRequest" },
        },
      },
    },
    responses: {
      200: {
        description: "Environment rollout restored",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/RolloutStatusResponse" },
          },
        },
      },
    },
  },
};
spec.paths["/v5/rollout/{siteKey}"] = rolloutPath;

const metrics = schemas.MetricsSummaryResponse;
metrics.properties.apiVersion.const = "5.3";
metrics.properties.rolloutSource = {
  $ref: "#/components/schemas/RolloutSource",
};
metrics.properties.latestRolloutChange = {
  oneOf: [
    { $ref: "#/components/schemas/RolloutEvent" },
    { type: "null" },
  ],
};
if (!metrics.required.includes("rolloutSource")) {
  metrics.required.push("rolloutSource");
}
if (!metrics.required.includes("latestRolloutChange")) {
  metrics.required.push("latestRolloutChange");
}

let serialized = JSON.stringify(spec, null, 2);
serialized = serialized
  .replaceAll('"required_version": "5.2"', '"required_version": "5.3"')
  .replaceAll("Caller must upgrade to API v5.2", "Caller must upgrade to API v5.3");
await writeFile(targetPath, `${serialized}\n`, "utf8");
console.log(
  JSON.stringify({
    generated: targetPath,
    paths: Object.keys(spec.paths).length,
    schemas: Object.keys(schemas).length,
  }),
);
