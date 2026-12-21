// DEBUG: dump the RAW DTDC tracking response for one AWB, so we can see exactly
// which fields DTDC returns (especially where — if anywhere — the expected-delivery
// date lives). Read-only, no side effects. Protected by INBOX_SECRET.
//
//   GET /api/admin/dtdc-track-raw?key=<INBOX_SECRET>&awb=<AWB>
//
// Returns { ok, awb, parsed:{status,edd,activities}, raw:<DTDC JSON> }. The `raw`
// block is DTDC's untouched response — scan its keys (trackHeader/header + each
// scan in trackDetails/details) for any date/EDD field we aren't reading yet.

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as dtdc from "@/lib/crm/dtdc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: NextRequest) {
  if (!authConfigured()) return NextResponse.json({ ok: false, error: "INBOX_SECRET not set" }, { status: 503 });
  if (!authOk(keyFromRequest(req))) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  const awb = String(req.nextUrl.searchParams.get("awb") || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 24);
  if (!awb) return NextResponse.json({ ok: false, error: "awb required" }, { status: 400 });

  let result: any = { ok: false };
  try {
    result = await dtdc.trackShipment(awb);
  } catch (e: any) {
    return NextResponse.json({ ok: false, awb, error: e?.message || "track failed" }, { status: 502 });
  }

  return NextResponse.json({
    ok: !!result?.ok,
    awb,
    parsed: {
      status: result?.status ?? null,
      edd_field_strExpectedDeliveryDate: result?.edd ?? null,
      activityCount: Array.isArray(result?.activities) ? result.activities.length : 0,
    },
    // DTDC's untouched response — look here for any delivery/EDD date key.
    raw: result?.raw ?? null,
  });
}
