// TEMP admin route — re-send the WF1 order-confirmation WhatsApp for ONE order
// that landed in the store but never got its confirmation (e.g. a PREPAID
// Razorpay orphan-rebuild that bypassed the Wix order-created webhook, so the
// wix-webhook's notify.sendOrderConfirmation never ran).
//
// Loads the order from OUR dashboard store (operator-edited address honoured)
// and calls notify.sendOrderConfirmation — the SAME send the wix-webhook makes.
// There is NO idempotency claim here (sendOrderConfirmation doesn't claim), so
// it WILL send even if a prior attempt was made. Use deliberately. The global
// WhatsApp send gate still applies (a dry-run when it is OFF).
//
//   POST /api/admin/resend-confirm   (x-inbox-key: INBOX_SECRET, or {key})
//   { "orderNumber":"11343" }               -> DRY RUN: shows the order fields.
//   { "orderNumber":"11343", "send":true }  -> actually send WF1.
//
// Protected by INBOX_SECRET. DELETE this route after the one-off resend.

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as ordersStore from "@/lib/crm/orders-store";
import * as notify from "@/lib/crm/notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    /* empty */
  }

  if (!authConfigured())
    return NextResponse.json({ ok: false, error: "INBOX_SECRET not configured." }, { status: 503 });
  if (!authOk(body?.key ?? keyFromRequest(req)))
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  const orderNumber = String(body?.orderNumber ?? "").trim();
  if (!orderNumber)
    return NextResponse.json({ ok: false, error: "orderNumber required." }, { status: 400 });

  const order: any = await ordersStore.getOrder(orderNumber);
  if (!order)
    return NextResponse.json({ ok: false, error: `Order ${orderNumber} not found in store.` }, { status: 404 });

  // WF1 template {{3}} is the amount; the store keeps the total as sellingPrice.
  if (order.amount == null || order.amount === "") order.amount = order.sellingPrice;

  const doSend = body?.send === true;
  const preview = {
    orderId: order.orderId,
    name: order.name,
    phone: order.waPhone || order.phone,
    amount: order.amount,
    paymentMode: order.paymentMode,
    product: order.product,
    colour: order.colour || null,
    qty: order.qty,
    hasAddress: !!order.address,
  };

  if (!doSend) return NextResponse.json({ ok: true, dryRun: true, preview });

  const res: any = await notify.sendOrderConfirmation(order);
  const sent = !!res?.ok && !res?.dryRun;
  return NextResponse.json({
    ok: sent,
    sent,
    preview,
    wamid: res?.data?.messages?.[0]?.id || null,
    error: res?.error
      ? String(res.error?.message || res.error)
      : res?.dryRun
      ? "send gate OFF (dry-run)"
      : null,
  });
}
