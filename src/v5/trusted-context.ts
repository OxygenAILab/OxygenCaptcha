import type { EdgeContext, EdgeVerification } from "./edge.js";

type HeaderBag = Record<string, string | string[] | undefined>;

export function trustedRiskContext(input: {
  edge?: EdgeContext | undefined;
  verification: EdgeVerification;
  headers: HeaderBag;
  ip: string;
}): { headers: HeaderBag; ip: string } {
  if (input.verification.status !== "verified" || !input.edge) {
    return {
      headers: input.headers,
      ip: input.ip,
    };
  }
  return {
    headers: {
      ...input.headers,
      "cf-connecting-ip": input.edge.sourceIp,
      "x-forwarded-for": input.edge.sourceIp,
      ...(input.edge.country ? { "cf-ipcountry": input.edge.country } : {}),
    },
    ip: input.edge.sourceIp,
  };
}
