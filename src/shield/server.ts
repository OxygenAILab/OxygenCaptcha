import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildEdgeContext,
  buildShieldProof,
  contentDigest,
  injectEdgeIntoJsonBody,
  normalizeClientIp,
  normalizedCountry,
  pathname,
  shouldInjectEdge,
} from "./context.js";
import {
  shieldProofHeaders,
  constantTimeShieldTokenMatch,
} from "../v5/shield-proof.js";
import type { EdgeContext } from "../v5/edge.js";

type ShieldConfig = {
  host: string;
  port: number;
  upstream: URL;
  upstreamHost: string;
  nodeId: string;
  region: string;
  keyId: string;
  version: string;
  privateKeyPem: string;
  ingressToken: string;
  allowedHosts: Set<string>;
  maxBodyBytes: number;
  heartbeatSeconds: number;
  upstreamClientCert?: string;
  upstreamClientKey?: string;
  upstreamCa?: string;
};

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`${key} is required`);
  }
  return value;
}

function readOptional(path: string | undefined): string | undefined {
  return path?.trim() ? readFileSync(resolve(path), "utf8") : undefined;
}

function integer(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Expected integer between ${min} and ${max}`);
  }
  return parsed;
}

function loadConfig(env: NodeJS.ProcessEnv = process.env): ShieldConfig {
  const privateKeyFile = required(env, "OXY_SHIELD_PRIVATE_KEY_FILE");
  const upstream = new URL(required(env, "OXY_SHIELD_UPSTREAM"));
  if (!["http:", "https:"].includes(upstream.protocol)) {
    throw new Error("OXY_SHIELD_UPSTREAM must use http or https");
  }
  if (upstream.pathname !== "/" || upstream.search || upstream.hash) {
    throw new Error("OXY_SHIELD_UPSTREAM must not contain a path, query, or fragment");
  }
  const allowedHosts = new Set(
    required(env, "OXY_SHIELD_ALLOWED_HOSTS")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
  if (allowedHosts.size === 0) {
    throw new Error("OXY_SHIELD_ALLOWED_HOSTS must contain at least one host");
  }
  const upstreamClientCert = readOptional(env.OXY_SHIELD_UPSTREAM_CLIENT_CERT);
  const upstreamClientKey = readOptional(env.OXY_SHIELD_UPSTREAM_CLIENT_KEY);
  const upstreamCa = readOptional(env.OXY_SHIELD_UPSTREAM_CA);
  if (
    upstream.protocol === "https:" &&
    (!upstreamClientCert || !upstreamClientKey || !upstreamCa)
  ) {
    throw new Error("HTTPS shield upstream requires a client certificate, key, and CA");
  }
  if (
    upstream.protocol === "http:" &&
    !["127.0.0.1", "::1", "localhost"].includes(upstream.hostname)
  ) {
    throw new Error("HTTP shield upstream must be a loopback SSH tunnel");
  }
  return {
    host: env.OXY_SHIELD_HOST?.trim() || "127.0.0.1",
    port: integer(env.OXY_SHIELD_PORT, 8797, 1, 65_535),
    upstream,
    upstreamHost: env.OXY_SHIELD_UPSTREAM_HOST?.trim() || allowedHosts.values().next().value!,
    nodeId: required(env, "OXY_SHIELD_NODE_ID"),
    region: env.OXY_SHIELD_REGION?.trim() || "HK",
    keyId: required(env, "OXY_SHIELD_KEY_ID"),
    version: env.OXY_SHIELD_VERSION?.trim() || "26.0.13-v5.2-shield.1",
    privateKeyPem: readFileSync(resolve(privateKeyFile), "utf8"),
    ingressToken: required(env, "OXY_SHIELD_INGRESS_TOKEN"),
    allowedHosts,
    maxBodyBytes: integer(env.OXY_SHIELD_MAX_BODY_BYTES, 131_072, 1024, 1_048_576),
    heartbeatSeconds: integer(env.OXY_SHIELD_HEARTBEAT_SECONDS, 30, 10, 300),
    ...(upstreamClientCert ? { upstreamClientCert } : {}),
    ...(upstreamClientKey ? { upstreamClientKey } : {}),
    ...(upstreamCa ? { upstreamCa } : {}),
  };
}

const config = loadConfig();
let activeConnections = 0;
let lastHeartbeatAt = 0;
let lastHeartbeatError: string | null = null;

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.length),
    "cache-control": "no-store",
    "x-oc-shield-version": config.version,
  });
  res.end(payload);
}

function requestHost(req: IncomingMessage): string {
  return (
    header(req.headers["x-oc-shield-host"]) ??
    header(req.headers.host) ??
    ""
  ).split(",")[0]?.trim().toLowerCase() ?? "";
}

function sourceIp(req: IncomingMessage): string | undefined {
  return normalizeClientIp(req.headers["x-oc-shield-client-ip"]);
}

function upstreamPath(req: IncomingMessage): string {
  const incoming = req.url || "/";
  const base = config.upstream.pathname.replace(/\/$/, "");
  return `${base}${incoming.startsWith("/") ? incoming : `/${incoming}`}`;
}

function upstreamHeaders(
  req: IncomingMessage,
  body: Buffer,
  host: string,
  clientIp: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (
      value === undefined ||
      [
        "host",
        "connection",
        "content-length",
        "content-digest",
        "transfer-encoding",
        "upgrade",
        "proxy-connection",
        "proxy-authorization",
        "te",
        "trailer",
      ].includes(name) ||
      ["forwarded", "cf-connecting-ip", "cf-ipcountry", "x-forwarded-for", "x-forwarded-host", "x-real-ip"].includes(name) ||
      name.startsWith("x-oc-edge-") ||
      name.startsWith("x-oc-shield-") ||
      name.startsWith("x-oc-signal-")
    ) {
      continue;
    }
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  const proof = buildShieldProof({
    keyId: config.keyId,
    privateKeyPem: config.privateKeyPem,
    method: req.method ?? "GET",
    path: req.url ?? "/",
    host,
    origin: header(req.headers.origin),
    body,
  });
  Object.assign(headers, shieldProofHeaders(proof));
  headers.host = config.upstreamHost;
  headers["x-forwarded-host"] = host;
  headers["x-forwarded-proto"] = "https";
  headers["content-length"] = String(body.length);
  if (clientIp) {
    headers["x-real-ip"] = clientIp;
    headers["x-forwarded-for"] = clientIp;
    headers["cf-connecting-ip"] = clientIp;
  }
  return headers;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > config.maxBodyBytes) {
      throw Object.assign(new Error("REQUEST_BODY_TOO_LARGE"), { statusCode: 413 });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function requestOptions(path: string, method: string, headers: Record<string, string>) {
  const options = {
    protocol: config.upstream.protocol,
    hostname: config.upstream.hostname,
    port: config.upstream.port || (config.upstream.protocol === "https:" ? 443 : 80),
    method,
    path,
    headers,
    ...(config.upstream.protocol === "https:"
      ? {
          servername: config.upstreamHost,
          ca: config.upstreamCa,
          cert: config.upstreamClientCert,
          key: config.upstreamClientKey,
          rejectUnauthorized: true,
        }
      : {}),
  };
  return options;
}

function proxyError(error: unknown): {
  status: number;
  code: string;
  message?: string;
} {
  const candidate = error as { statusCode?: unknown; message?: unknown };
  if (
    typeof candidate.statusCode === "number" &&
    Number.isInteger(candidate.statusCode) &&
    candidate.statusCode >= 400 &&
    candidate.statusCode <= 599
  ) {
    return {
      status: candidate.statusCode,
      code:
        typeof candidate.message === "string"
          ? candidate.message
          : "SHIELD_REQUEST_REJECTED",
    };
  }
  if (candidate.message === "INVALID_JSON_BODY") {
    return { status: 400, code: "INVALID_JSON_BODY" };
  }
  if (candidate.message === "JSON_OBJECT_REQUIRED") {
    return { status: 400, code: "JSON_OBJECT_REQUIRED" };
  }
  if (candidate.message === "UPSTREAM_TIMEOUT") {
    return { status: 504, code: "UPSTREAM_TIMEOUT" };
  }
  return {
    status: 502,
    code: "UPSTREAM_UNAVAILABLE",
    ...(typeof candidate.message === "string"
      ? { message: candidate.message }
      : {}),
  };
}

async function proxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const host = requestHost(req);
  if (!config.allowedHosts.has(host)) {
    json(res, 421, { error: "HOST_NOT_ALLOWED" });
    return;
  }
  const ingressToken = header(req.headers["x-oc-shield-ingress-token"]);
  if (!constantTimeShieldTokenMatch(config.ingressToken, ingressToken)) {
    console.warn(
      JSON.stringify({
        event: "shield_ingress_rejected",
        path: req.url,
        method: req.method,
        host,
        ingressTokenPresent: Boolean(ingressToken),
        ingressTokenLength: ingressToken?.length ?? 0,
      }),
    );
    json(res, 403, { error: "SHIELD_INGRESS_REJECTED" });
    return;
  }
  const clientIp = sourceIp(req);
  if (!clientIp) {
    json(res, 400, { error: "CLIENT_IP_MISSING" });
    return;
  }

  let body: Buffer = Buffer.alloc(0);
  let signedEdge: EdgeContext | undefined;
  const needsBody =
    req.method !== "GET" &&
    req.method !== "HEAD" &&
    req.method !== "OPTIONS";
  if (needsBody) {
    body = await readBody(req);
  }
  if (shouldInjectEdge(req.method ?? "GET", req.url ?? "/")) {
    signedEdge = buildEdgeContext({
      nodeId: config.nodeId,
      region: config.region,
      keyId: config.keyId,
      privateKeyPem: config.privateKeyPem,
      sourceIp: clientIp,
      country: normalizedCountry(req.headers["x-oc-shield-country"]),
      tlsVersion: header(req.headers["x-oc-shield-tls-version"]),
      alpn: header(req.headers["x-oc-shield-alpn"]),
      sni: header(req.headers["x-oc-shield-sni"]),
      userAgent: header(req.headers["user-agent"]),
    });
    body = injectEdgeIntoJsonBody(body, signedEdge);
  }

  const headers = upstreamHeaders(req, body, host, clientIp);
  if (signedEdge) {
    headers["x-oc-edge-key-id"] = signedEdge.keyId;
    headers["x-oc-edge-timestamp"] = signedEdge.timestamp;
    headers["x-oc-edge-nonce"] = signedEdge.nonce;
    headers["x-oc-edge-signature"] = signedEdge.signature ?? "";
  }
  if (needsBody) {
    headers["content-digest"] = contentDigest(body);
  }
  const path = upstreamPath(req);
  const transport = config.upstream.protocol === "https:" ? httpsRequest : httpRequest;
  await new Promise<void>((done) => {
    const upstreamReq = transport(requestOptions(path, req.method ?? "GET", headers), (upstreamRes) => {
      const responseHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (
          value === undefined ||
          ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"].includes(name)
        ) {
          continue;
        }
        responseHeaders[name] = name === "set-cookie" && Array.isArray(value) ? value : Array.isArray(value) ? value.join(", ") : value;
      }
      responseHeaders["x-oc-shield-version"] = config.version;
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on("end", done);
    });
    upstreamReq.setTimeout(15_000, () => upstreamReq.destroy(new Error("UPSTREAM_TIMEOUT")));
    upstreamReq.on("error", (error) => {
      if (!res.headersSent) {
        const failure = proxyError(error);
        json(res, failure.status, {
          error: failure.code,
          ...(failure.message ? { message: failure.message } : {}),
        });
      } else {
        res.destroy(error);
      }
      done();
    });
    if (needsBody) {
      upstreamReq.end(body);
    } else {
      req.pipe(upstreamReq);
    }
  });
}

async function heartbeat(): Promise<void> {
  try {
    const observedAt = new Date();
    const edge = buildEdgeContext({
      nodeId: config.nodeId,
      region: config.region,
      keyId: config.keyId,
      privateKeyPem: config.privateKeyPem,
      sourceIp: "127.0.0.1",
      httpVersion: "1.1",
      headerNames: [],
      userAgent: `OxygenChallenge-Shield/${config.version}`,
      observedAt,
    });
    const body = Buffer.from(
      JSON.stringify({
        edge,
        status: lastHeartbeatError ? "degraded" : "healthy",
        activeConnections,
        configVersion: config.version,
      }),
    );
    const path = `${config.upstream.pathname.replace(/\/$/, "")}/v5/edge/heartbeat`;
    const proof = buildShieldProof({
      keyId: config.keyId,
      privateKeyPem: config.privateKeyPem,
      method: "POST",
      path: "/v5/edge/heartbeat",
      host: config.upstreamHost,
      body,
      observedAt,
    });
    const headers = {
      host: config.upstreamHost,
      "content-type": "application/json",
      "content-length": String(body.length),
      "content-digest": contentDigest(body),
      "x-oxygen-challenge-api-version": "5.2",
      "x-oc-edge-key-id": edge.keyId,
      "x-oc-edge-timestamp": edge.timestamp,
      "x-oc-edge-nonce": edge.nonce,
      "x-oc-edge-signature": edge.signature ?? "",
      "x-forwarded-host": config.upstreamHost,
      "x-forwarded-proto": "https",
      ...shieldProofHeaders(proof),
    };
    const transport = config.upstream.protocol === "https:" ? httpsRequest : httpRequest;
    await new Promise<void>((resolvePromise, reject) => {
      const req = transport(requestOptions(path, "POST", headers), (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          if ((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300) {
            lastHeartbeatAt = Date.now();
            lastHeartbeatError = null;
            resolvePromise();
          } else {
            const responseBody = Buffer.concat(chunks).toString("utf8").slice(0, 1000);
            reject(
              new Error(
                `HEARTBEAT_HTTP_${res.statusCode ?? 0}:${responseBody}`,
              ),
            );
          }
        });
      });
      req.setTimeout(10_000, () => req.destroy(new Error("HEARTBEAT_TIMEOUT")));
      req.on("error", reject);
      req.end(body);
    });
  } catch (error) {
    lastHeartbeatError = error instanceof Error ? error.message : String(error);
  }
}

const server = createServer((req, res) => {
  activeConnections += 1;
  res.on("close", () => {
    activeConnections = Math.max(0, activeConnections - 1);
  });
  const route = pathname(req.url ?? "/");
  if (route === "/shield/healthz") {
    json(res, 200, {
      status: "ok",
      version: config.version,
      nodeId: config.nodeId,
      keyId: config.keyId,
    });
    return;
  }
  if (route === "/shield/ready") {
    const maxAgeMs = Math.max(config.heartbeatSeconds * 3, 60) * 1000;
    const ready = lastHeartbeatAt > 0 && Date.now() - lastHeartbeatAt < maxAgeMs;
    json(res, ready ? 200 : 503, {
      status: ready ? "ready" : "not_ready",
      version: config.version,
      lastHeartbeatAt: lastHeartbeatAt ? new Date(lastHeartbeatAt).toISOString() : null,
      error: lastHeartbeatError,
    });
    return;
  }
  if (route === "/shield/meta") {
    json(res, 200, {
      name: "OxygenChallenge Shield",
      version: config.version,
      nodeId: config.nodeId,
      region: config.region,
      keyId: config.keyId,
      capabilities: {
        edgeSignature: true,
        shieldProof: true,
        requestBodyInjection: true,
        tlsMetadataForwarding: false,
        ja4: false,
        ja4h: false,
        h2Settings: false,
        headerOrderHash: false,
      },
    });
    return;
  }
  void proxy(req, res).catch((error) => {
    const failure = proxyError(error);
    console.error(
      JSON.stringify({
        event: "shield_proxy_error",
        path: req.url,
        method: req.method,
        host: requestHost(req),
        statusCode: failure.status,
        error: failure.code,
        message: failure.message ?? String(error),
      }),
    );
    if (!res.headersSent) {
      json(res, failure.status, {
        error: failure.code,
      });
    } else {
      res.destroy(error as Error);
    }
  });
});

server.requestTimeout = 20_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;

const timer = setInterval(() => void heartbeat(), config.heartbeatSeconds * 1000);
timer.unref();

server.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      event: "shield_started",
      version: config.version,
      host: config.host,
      port: config.port,
      upstream: config.upstream.origin,
      nodeId: config.nodeId,
      keyId: config.keyId,
    }),
  );
  void heartbeat();
});

const shutdown = (signal: string): void => {
  clearInterval(timer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
  console.log(JSON.stringify({ event: "shield_shutdown", signal }));
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
