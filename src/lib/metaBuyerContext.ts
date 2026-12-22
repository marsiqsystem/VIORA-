import { readCookieRaw } from "@/lib/metaFbc";

// Who the buyer's browser is, as Meta's Conversions API needs it. Normally read
// from the buyer's own request. When the Razorpay webhook rebuilds an order the
// request comes from our server, so the context saved at payment time is used.
export type MetaBuyerContext = {
  fbp?: string;
  fbc?: string;
  clientIp?: string;
  userAgent?: string;
  eventSourceUrl?: string;
};

export function buyerContextFromHeaders(headers: Headers): MetaBuyerContext {
  const cookieHeader = headers.get("cookie") || "";
  const forwardedFor = headers.get("x-forwarded-for") || "";
  return {
    // Meta's _fbc / _fbp cookies must be forwarded byte-for-byte. Decoding would
    // rewrite the embedded fbclid, which Meta flags as "modified fbclid value in
    // fbc" and tanks match quality, so read these two RAW (see metaFbc.ts).
    fbp: readCookieRaw(cookieHeader, "_fbp"),
    fbc: readCookieRaw(cookieHeader, "_fbc"),
    clientIp:
      forwardedFor.split(",")[0].trim() || headers.get("x-real-ip") || undefined,
    userAgent: headers.get("user-agent") || undefined,
    eventSourceUrl: headers.get("referer") || undefined,
  };
}

/** A saved context from a request body, or null when none was sent. */
export function parseBuyerContext(raw: unknown): MetaBuyerContext | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown) =>
    typeof v === "string" && v && v.length <= 2000 ? v : undefined;
  return {
    fbp: str(r.fbp),
    fbc: str(r.fbc),
    clientIp: str(r.clientIp),
    userAgent: str(r.userAgent),
    eventSourceUrl: str(r.eventSourceUrl),
  };
}
