// POST /api/cod-eligibility
// Body: { phone?, pincode?, city?, state? }  (state may be a Wix "IN-XX" code or a name)
// -> { ok, codAllowed, forcePrepaid, reason, message, area, threshold }
//
// Checkout calls this once the delivery area + phone are known, to decide whether
// to offer Cash-on-Delivery or push the customer to prepaid-only. The whole gate
// is dark unless COD_GATE_ENABLED=1 (then it always returns codAllowed:true).
//
// This endpoint is ADVISORY for the UI; /api/wix/checkout re-decides server-side
// before creating a COD order, so the gate can't be bypassed from the browser.

import { NextRequest, NextResponse } from "next/server";
import { INDIAN_STATES } from "@/lib/indiaStates";
import { assessCodEligibility } from "@/lib/crm/codPolicy";
import { clientIp, isRateLimited } from "@/lib/apiGuard";

export const runtime = "nodejs";

const CODE_TO_NAME = new Map(INDIAN_STATES.map((s) => [s.code.toUpperCase(), s.name]));
const resolveStateName = (s: string) => {
  const raw = String(s || "").trim();
  return CODE_TO_NAME.get(raw.toUpperCase()) || raw;
};

export async function POST(req: NextRequest) {
  // Abuse throttle (unauthenticated, KV-backed lookup). Generous — a real
  // checkout calls this a handful of times as the address fills in. Over the
  // cap we fail OPEN with a neutral verdict so a genuine shopper is never
  // blocked, matching this endpoint's fail-open philosophy.
  if (isRateLimited(`cod-elig:${clientIp(req)}`, 40, 10 * 60 * 1000)) {
    return NextResponse.json({ ok: true, codAllowed: true, forcePrepaid: false, message: "" });
  }
  try {
    const body = await req.json().catch(() => ({}));
    const address = {
      pincode: String(body?.pincode || ""),
      city: String(body?.city || ""),
      state: resolveStateName(body?.state || ""),
    };
    const phone = String(body?.phone || "");
    const extra = {
      email: String(body?.email || ""),
      line1: String(body?.addressLine1 || body?.line1 || ""),
      landmark: String(body?.addressLine2 || body?.landmark || ""),
    };
    const decision = await assessCodEligibility(address, phone, extra);
    // SECURITY: this is an UNAUTHENTICATED endpoint. Never echo back this phone's
    // order history (decision.phone = {orders,delivered,failed,priorFail,...}) or
    // the raw area RTO stats (decision.area) — otherwise anyone could POST a phone
    // number and read a customer's delivered/RTO/cancel counts. The checkout UI
    // only needs the gate verdict + nudge message, and /api/wix/checkout re-decides
    // server-side, so nothing is lost. `reason` is dropped too (it leaks e.g.
    // "prior-order-not-received").
    return NextResponse.json(
      {
        ok: true,
        codAllowed: decision.codAllowed,
        forcePrepaid: decision.forcePrepaid,
        message: decision.message || "",
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err: any) {
    console.warn("[cod-eligibility] failed:", err?.message || err);
    // Fail OPEN — never block a sale on an error.
    return NextResponse.json({ ok: false, codAllowed: true, forcePrepaid: false, reason: "error", message: "" });
  }
}
