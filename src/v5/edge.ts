import {
  createHash,
  createPublicKey,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import type { V5Config } from "../types.js";
import type { V5Store } from "./store.js";

export type EdgeContext = {
  nodeId: string;
  region: string;
  sourceIp: string;
  asn?: number;
  country?: string;
  observedAt: string;
  tls?: {
    version?: string;
    alpn?: string;
    ja4?: string;
    ja4h?: string;
    sniHash?: string;
  };
  http?: {
    version?: "1.1" | "2" | "3";
    headerCount?: number;
    headerOrderHash?: string;
    h2SettingsHash?: string;
    h2WindowHash?: string;
    h2PriorityHash?: string;
  };
  timing?: {
    connectionMs?: number;
    tlsHandshakeMs?: number;
    requestStartOffsetMs?: number;
  };
  riskHints?: {
    datacenter?: boolean;
    proxy?: boolean;
    tor?: boolean;
    webFetchShape?: boolean;
    headlessHeaderProfile?: boolean;
  };
  resourceGraphScore?: number;
  keyId: string;
  timestamp: string;
  nonce: string;
  signature?: string;
};

export type EdgeVerification = {
  status: "verified" | "absent" | "invalid" | "stale";
  nodeId?: string;
  keyId?: string;
  ageMs?: number;
  reason?: string;
};

type EdgeHeaders = Record<string, string | string[] | undefined>;

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function sha256Base64url(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("base64url");
}

export function canonicalJson(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Canonical JSON does not support non-finite numbers");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const entries = Object.keys(object)
      .filter((key) => object[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
    return `{${entries.join(",")}}`;
  }
  throw new Error(`Unsupported canonical JSON value: ${typeof value}`);
}

function edgeWithoutSignature(edge: EdgeContext): Omit<EdgeContext, "signature"> {
  const { signature: _signature, ...payload } = edge;
  return payload;
}

export function edgeSignatureInput(edge: EdgeContext): string {
  return [
    "OC-EDGE-V1",
    edge.keyId,
    edge.timestamp,
    edge.nonce,
    sha256Base64url(canonicalJson(edgeWithoutSignature(edge))),
  ].join("\n");
}

export function publicKeyFromConfig(value: string) {
  if (value.includes("BEGIN PUBLIC KEY")) {
    return createPublicKey(value);
  }
  return createPublicKey({
    key: Buffer.from(value, "base64url"),
    format: "der",
    type: "spki",
  });
}

export function signEdgeContext(edge: Omit<EdgeContext, "signature">, privateKeyPem: string): EdgeContext {
  const unsigned = edge as EdgeContext;
  return {
    ...edge,
    signature: sign(null, Buffer.from(edgeSignatureInput(unsigned)), privateKeyPem).toString(
      "base64url",
    ),
  };
}

export function verifyEdgeContext(
  config: V5Config,
  store: V5Store,
  headers: EdgeHeaders,
  edge: EdgeContext | undefined,
  rawBody?: Buffer,
  now = Date.now(),
): EdgeVerification {
  if (!edge) {
    return config.edgeRequired
      ? { status: "invalid", reason: "EDGE_CONTEXT_REQUIRED" }
      : { status: "absent" };
  }

  const keyId = header(headers["x-oc-edge-key-id"]);
  const timestamp = header(headers["x-oc-edge-timestamp"]);
  const nonce = header(headers["x-oc-edge-nonce"]);
  const signature = header(headers["x-oc-edge-signature"]);
  if (!keyId || !timestamp || !nonce || !signature) {
    return {
      status: "invalid",
      ...(keyId ? { keyId } : {}),
      reason: "INCOMPLETE_EDGE_AUTH",
    };
  }
  const contentDigest = header(headers["content-digest"]);
  if (!contentDigest) {
    return { status: "invalid", keyId, reason: "CONTENT_DIGEST_REQUIRED" };
  }
  if (!rawBody) {
    return { status: "invalid", keyId, reason: "CONTENT_DIGEST_BODY_MISSING" };
  }
  const sha256Digest = contentDigest
    .split(",")
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith("sha-256=:") && entry.endsWith(":"));
  if (!sha256Digest) {
    return { status: "invalid", keyId, reason: "CONTENT_DIGEST_UNSUPPORTED" };
  }
  const expectedDigest = createHash("sha256").update(rawBody).digest();
  const actualDigest = Buffer.from(
    sha256Digest.slice("sha-256=:".length, -1),
    "base64",
  );
  if (
    actualDigest.length !== expectedDigest.length ||
    !timingSafeEqual(actualDigest, expectedDigest)
  ) {
    return { status: "invalid", keyId, reason: "CONTENT_DIGEST_MISMATCH" };
  }
  if (keyId !== edge.keyId || timestamp !== edge.timestamp || nonce !== edge.nonce) {
    return { status: "invalid", keyId, reason: "EDGE_AUTH_FIELD_MISMATCH" };
  }

  const registered = config.edgeKeys[keyId];
  if (!registered || registered.status === "retired") {
    return { status: "invalid", keyId, reason: "UNKNOWN_EDGE_KEY" };
  }
  if (registered.notBefore && now < Date.parse(registered.notBefore)) {
    return { status: "invalid", keyId, reason: "EDGE_KEY_NOT_YET_VALID" };
  }
  if (registered.notAfter && now >= Date.parse(registered.notAfter)) {
    return { status: "invalid", keyId, reason: "EDGE_KEY_EXPIRED" };
  }
  if (registered.nodeId !== edge.nodeId) {
    return { status: "invalid", keyId, nodeId: edge.nodeId, reason: "EDGE_NODE_KEY_MISMATCH" };
  }

  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) {
    return { status: "invalid", keyId, nodeId: edge.nodeId, reason: "INVALID_EDGE_TIMESTAMP" };
  }
  const ageMs = now - timestampMs;
  if (Math.abs(ageMs) > config.edgeMaxSkewSeconds * 1000) {
    return {
      status: "stale",
      keyId,
      nodeId: edge.nodeId,
      ageMs,
      reason: "EDGE_TIMESTAMP_OUT_OF_WINDOW",
    };
  }

  let signatureOk = false;
  try {
    signatureOk = verify(
      null,
      Buffer.from(edgeSignatureInput({ ...edge, keyId, timestamp, nonce, signature })),
      publicKeyFromConfig(registered.publicKey),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return { status: "invalid", keyId, nodeId: edge.nodeId, reason: "EDGE_SIGNATURE_INVALID" };
  }

  if (!store.consumeEdgeNonce(keyId, nonce, timestampMs + config.edgeMaxSkewSeconds * 1000 + 120_000)) {
    return { status: "invalid", keyId, nodeId: edge.nodeId, reason: "EDGE_NONCE_REPLAYED" };
  }

  return {
    status: "verified",
    keyId,
    nodeId: edge.nodeId,
    ageMs,
  };
}
