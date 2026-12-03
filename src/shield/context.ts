import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import {
  sha256Base64url,
  signEdgeContext,
  type EdgeContext,
} from "../v5/edge.js";
import {
  signShieldProof,
  type ShieldProof,
} from "../v5/shield-proof.js";

const EDGE_BODY_PATHS = new Set([
  "/v5/sessions",
  "/v5/assess",
  "/v5/clearance/check",
]);

export function pathname(url: string): string {
  return url.split("?")[0] ?? "/";
}

export function shouldInjectEdge(method: string, url: string): boolean {
  return method.toUpperCase() === "POST" && EDGE_BODY_PATHS.has(pathname(url));
}

export function normalizeClientIp(
  value: string | string[] | undefined,
  fallback?: string,
): string | undefined {
  const candidate = (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim();
  if (candidate && isIP(candidate) !== 0) {
    return candidate;
  }
  const normalizedFallback = fallback?.replace(/^::ffff:/, "");
  return normalizedFallback && isIP(normalizedFallback) !== 0
    ? normalizedFallback
    : undefined;
}

export function normalizedCountry(
  value: string | string[] | undefined,
): string | undefined {
  const country = (Array.isArray(value) ? value[0] : value)?.trim().toUpperCase();
  return country && /^[A-Z]{2}$/.test(country) && country !== "XX"
    ? country
    : undefined;
}

export function buildEdgeContext(input: {
  nodeId: string;
  region: string;
  keyId: string;
  privateKeyPem: string;
  sourceIp: string;
  country?: string | undefined;
  tlsVersion?: string | undefined;
  alpn?: string | undefined;
  sni?: string | undefined;
  httpVersion?: string | undefined;
  headerNames?: string[] | undefined;
  userAgent?: string | undefined;
  observedAt?: Date | undefined;
}): EdgeContext {
  const observedAt = input.observedAt ?? new Date();
  const userAgent = input.userAgent ?? "";
  const tls = {
    ...(input.tlsVersion ? { version: input.tlsVersion } : {}),
    ...(input.alpn ? { alpn: input.alpn } : {}),
    ...(input.sni ? { sniHash: sha256Base64url(input.sni.toLowerCase()) } : {}),
  };
  const httpVersion: "1.1" | "2" | "3" | undefined =
    input.httpVersion === "2.0"
      ? "2"
      : input.httpVersion === "3.0"
        ? "3"
        : input.httpVersion
          ? "1.1"
          : undefined;
  const headerNames = input.headerNames ?? [];
  const http = httpVersion
    ? {
        version: httpVersion,
        headerCount: headerNames.length,
        ...(headerNames.length > 0
          ? { headerOrderHash: sha256Base64url(headerNames.join("\n")) }
          : {}),
      }
    : undefined;
  return signEdgeContext(
    {
      nodeId: input.nodeId,
      region: input.region,
      sourceIp: input.sourceIp,
      ...(input.country ? { country: input.country } : {}),
      observedAt: observedAt.toISOString(),
      ...(Object.keys(tls).length > 0 ? { tls } : {}),
      ...(http ? { http } : {}),
      riskHints: {
        webFetchShape:
          /(?:curl|wget|python-requests|python-httpx|httpx|node-fetch|undici|go-http-client|libwww-perl)\//i.test(
            userAgent,
          ) || userAgent.trim() === "",
        headlessHeaderProfile: /(?:HeadlessChrome|Playwright|Puppeteer)/i.test(
          userAgent,
        ),
      },
      keyId: input.keyId,
      timestamp: observedAt.toISOString(),
      nonce: randomBytes(18).toString("base64url"),
    },
    input.privateKeyPem,
  );
}

export function injectEdgeIntoJsonBody(rawBody: Buffer, edge: EdgeContext): Buffer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new Error("INVALID_JSON_BODY");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON_OBJECT_REQUIRED");
  }
  return Buffer.from(
    JSON.stringify({
      ...(parsed as Record<string, unknown>),
      edge,
    }),
  );
}

export function buildShieldProof(input: {
  keyId: string;
  privateKeyPem: string;
  method: string;
  path: string;
  host: string;
  origin?: string | undefined;
  body?: Buffer | undefined;
  observedAt?: Date | undefined;
}): ShieldProof {
  const observedAt = input.observedAt ?? new Date();
  return signShieldProof(
    {
      keyId: input.keyId,
      timestamp: observedAt.toISOString(),
      nonce: randomBytes(18).toString("base64url"),
    },
    {
      method: input.method,
      path: input.path,
      host: input.host,
      origin: input.origin,
      body: input.body,
    },
    input.privateKeyPem,
  );
}

export function contentDigest(body: Buffer): string {
  return `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
}
