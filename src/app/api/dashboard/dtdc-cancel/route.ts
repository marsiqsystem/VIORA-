// Cancel a DTDC CONSIGNMENT only — NOT the order. Use this to undo a DTDC booking
// whose details were wrong (e.g. a bad name/phone/email baked into the label) so the
// order can be re-booked cleanly. It deliberately does NOT touch the order's lifecycle
// status to "cancelled" and sends the customer NOTHING — the order stays live and
// ship-ready. (The dashboard's order-cancel path, which DOES message the customer,
// lives in cancel-order; keep the two separate.)
//
//   POST /api/dashboard/dtdc-cancel?key=<INBOX_SECRET>
//     body: { orderId }            // cancels the order's current DTDC AWB
//   -> { ok, awb, order }
//
// Only works while the consignment is still cancellable on DTDC's side (softdata /
// not yet picked up). DTDC bills on pickup/movement, so a not-picked consignment
// cancels free; a picked one is refused by DTDC and left as-is.

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as ordersStore from "@/lib/crm/orders-store";
import * as dtdc from "@/lib/crm/dtdc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: NextRequest) {
  if (!authConfigured()) return NextResponse.json({ ok: false, error: "INBOX_SECRET not set" }, { status: 503 });
  if (!authOk(keyFromRequest(req))) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let body: any = {};
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: "bad JSON" }, { status: 400 }); }
  const orderId = String(body?.orderId || "").trim();
  if (!orderId) return NextResponse.json({ ok: false, error: "orderId required" }, { status: 400 });

  const order = await ordersStore.getOrder(orderId);
  if (!order) return NextResponse.json({ ok: false, error: "order not found" }, { status: 404 });

  const awb = String(body?.awb || order.awb || "").trim();
  if (!awb || /^MOCK/i.test(awb)) return NextResponse.json({ ok: false, error: "no real DTDC AWB on this order" }, { status: 400 });
  if (String(order.courier || "").toLowerCase() !== "dtdc") {
    return NextResponse.json({ ok: false, error: `order is on ${order.courier || "no courier"}, not DTDC` }, { status: 400 });
  }

  const res: any = await dtdc.cancelShipment(awb);
  if (!res.ok) return NextResponse.json({ ok: false, error: res.error || "DTDC cancel failed", raw: res.raw }, { status: 502 });

  // Consignment cancelled on DTDC. Free the order so it can be re-booked: drop the AWB
  // + courier and return it to a ship-ready state. No customer message, no order-cancel.
  await ordersStore.updateOrder(orderId, { awb: "", courier: "", courierService: "", status: "confirmed", statusAt: Date.now() });
  const updated = await ordersStore.getOrder(orderId);
  return NextResponse.json({ ok: true, awb, order: updated });
}
