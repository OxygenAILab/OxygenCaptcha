import { sign, timingSafeEqual, verify } from "node:crypto";
import type { V5Config } from "../types.js";
import { publicKeyFromConfig, sha256Base64url } from "./edge.js";
import type { V5Store } from "./store.js";

type HeaderBag = Record<string, string | string[] | undefined>;

export type ShieldProof = {
  keyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
};

export type ShieldProofVerification = {
  status: "verified" | "absent" | "invalid" | "stale";
  keyId?: string;
  nodeId?: string;
  ageMs?: number;
  reason?: string;
};

export type ShieldRequestEvidence = {
  method: string;
  path: string;
  host: string;
  origin?: string | undefined;
  body?: Buffer | undefined;
};

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function shieldRequestHost(headers: HeaderBag): string {
  const forwarded = header(headers["x-forwarded-host"]);
  const host = forwarded ?? header(headers.host) ?? "";
  return host.split(",")[0]?.trim().toLowerCase() ?? "";
}

export function shieldProofInput(
  proof: Pick<ShieldProof, "keyId" | "timestamp" | "nonce">,
  request: ShieldRequestEvidence,
): string {
  return [
    "OC-SHIELD-V1",
    request.method.toUpperCase(),
    request.path,
    request.host.trim().toLowerCase(),
    (request.origin ?? "").trim().toLowerCase(),
    proof.timestamp,
    proof.nonce,
    sha256Base64url(request.body ?? Buffer.alloc(0)),
  ].join("\n");
}

export function signShieldProof(
  proof: Omit<ShieldProof, "signature">,
  request: ShieldRequestEvidence,
  privateKeyPem: string,
): ShieldProof {
  return {
    ...proof,
    signature: sign(
      null,
      Buffer.from(shieldProofInput(proof, request)),
      privateKeyPem,
    ).toString("base64url"),
  };
}

export function shieldProofHeaders(proof: ShieldProof): Record<string, string> {
  return {
    "x-oc-shield-key-id": proof.keyId,
    "x-oc-shield-timestamp": proof.timestamp,
    "x-oc-shield-nonce": proof.nonce,
    "x-oc-shield-signature": proof.signature,
  };
}

export function verifyShieldProof(
  config: V5Config,
  store: V5Store,
  headers: HeaderBag,
  request: ShieldRequestEvidence,
  now = Date.now(),
): ShieldProofVerification {
  const keyId = header(headers["x-oc-shield-key-id"]);
  const timestamp = header(headers["x-oc-shield-timestamp"]);
  const nonce = header(headers["x-oc-shield-nonce"]);
  const signature = header(headers["x-oc-shield-signature"]);
  if (!keyId || !timestamp || !nonce || !signature) {
    return config.shieldRequired
      ? { status: "invalid", reason: "SHIELD_PROOF_REQUIRED" }
      : { status: "absent" };
  }

  const registered = config.edgeKeys[keyId];
  if (!registered || registered.status === "retired") {
    return { status: "invalid", keyId, reason: "UNKNOWN_SHIELD_KEY" };
  }
  if (registered.notBefore && now < Date.parse(registered.notBefore)) {
    return { status: "invalid", keyId, reason: "SHIELD_KEY_NOT_YET_VALID" };
  }
  if (registered.notAfter && now >= Date.parse(registered.notAfter)) {
    return { status: "invalid", keyId, reason: "SHIELD_KEY_EXPIRED" };
  }
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) {
    return {
      status: "invalid",
      keyId,
      nodeId: registered.nodeId,
      reason: "INVALID_SHIELD_TIMESTAMP",
    };
  }
  const ageMs = now - timestampMs;
  if (Math.abs(ageMs) > config.edgeMaxSkewSeconds * 1000) {
    return {
      status: "stale",
      keyId,
      nodeId: registered.nodeId,
      ageMs,
      reason: "SHIELD_TIMESTAMP_OUT_OF_WINDOW",
    };
  }

  let signatureOk = false;
  try {
    signatureOk = verify(
      null,
      Buffer.from(
        shieldProofInput(
          {
            keyId,
            timestamp,
            nonce,
          },
          request,
        ),
      ),
      publicKeyFromConfig(registered.publicKey),
      Buffer.from(signature, "base64url"),
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    return {
      status: "invalid",
      keyId,
      nodeId: registered.nodeId,
      reason: "SHIELD_SIGNATURE_INVALID",
    };
  }
  if (
    !store.consumeEdgeNonce(
      `shield:${keyId}`,
      nonce,
      timestampMs + config.edgeMaxSkewSeconds * 1000 + 120_000,
    )
  ) {
    return {
      status: "invalid",
      keyId,
      nodeId: registered.nodeId,
      reason: "SHIELD_NONCE_REPLAYED",
    };
  }
  return {
    status: "verified",
    keyId,
    nodeId: registered.nodeId,
    ageMs,
  };
}

export function constantTimeShieldTokenMatch(
  expected: string,
  actual: string | undefined,
): boolean {
  if (!actual) {
    return false;
  }
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}
