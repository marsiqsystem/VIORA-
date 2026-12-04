// Stream a DTDC 4x6 shipping-label PDF to the operator.
//
//   GET /api/dashboard/dtdc-label?key=<INBOX_SECRET>&awb=<AWB>
//     (or &orderId=<id> to resolve the AWB from the dashboard store)
//   -> application/pdf
//
// The DTDC label endpoint is an authenticated GET (api-key header), so the browser
// can't open it directly — this route adds the key server-side and streams the PDF.

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as ordersStore from "@/lib/crm/orders-store";
import * as dtdc from "@/lib/crm/dtdc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  if (!authConfigured()) return NextResponse.json({ ok: false, error: "INBOX_SECRET not set" }, { status: 503 });
  if (!authOk(keyFromRequest(req))) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  let awb = String(url.searchParams.get("awb") || "").trim();
  const orderId = String(url.searchParams.get("orderId") || "").trim();
  if (!awb && orderId) {
    const order = await ordersStore.getOrder(orderId);
    awb = String(order?.awb || "").trim();
  }
  if (!awb) return NextResponse.json({ ok: false, error: "awb or orderId required" }, { status: 400 });

  const r = await dtdc.getLabel(awb);
  if (!r.ok || !r.buffer) {
    return NextResponse.json({ ok: false, error: r.error || "label unavailable" }, { status: 502 });
  }
  return new NextResponse(Buffer.from(r.buffer), {
    status: 200,
    headers: {
      "Content-Type": r.contentType || "application/pdf",
      "Content-Disposition": `inline; filename="dtdc-${awb}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}
