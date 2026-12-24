// TEMP admin route — book a DTDC shipment for a REPLACEMENT / exchange parcel that
// reuses a SOURCE order's customer + address but with an OVERRIDDEN product + COD
// amount. The normal picker (/api/dashboard/assign-courier) can only book the
// product + price already stored on the order, so it can't do an exchange where the
// customer now wants a DIFFERENT item at a DIFFERENT price. This does.
//
// Example: Salman (#11328) was shipped "Royal Heartfall Set - Blue" @ ₹648 (already
// dispatched → RTO). He now wants "Scarlet Bloom Set - Crystal clear" (D-018) @ ₹548
// to his SAME address. This books that as a fresh DTDC consignment with the correct
// label (product + COD both right), without touching the original #11328 record.
//
//   POST /api/admin/dtdc-reship   (x-inbox-key: INBOX_SECRET, or {key})
//   body: {
//     "sourceOrderId": "11328",      // copy name/phone/email/address from this order
//     "amount": 548,                 // COD amount (also the declared value)
//     "product": "Scarlet Bloom Set - Crystal clear",
//     "sku": "D-018",
//     "paymentMode": "COD",          // default "COD" (use "PREPAID" to collect nothing)
//     "refSuffix": "2",              // reference = VJ-#<sourceOrderId>-<suffix>; default "2"
//     "newOrderId": "11328-2",       // dashboard record id; default `${source}-${suffix}`
//     "record": true,                // also record a dashboard order (default true)
//     "send": false                  // false = DRY RUN (preview only); true = BOOK (charge!)
//   }
//
// Reads the source order from OUR dashboard store so the operator-EDITED address is
// honoured. Protected by INBOX_SECRET. DELETE this route once the parcel has shipped.
//
// NOTE on tracking: the DTDC status webhook strips a trailing "-<n>" from the
// reference, so pushes for VJ-#<source>-<n> correlate back to the SOURCE order
// number — the recorded replacement record (newOrderId) won't auto-advance from the
// webhook. It's recorded so the operator can SEE + print the replacement; advance it
// manually or via the DTDC panel.

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as ordersStore from "@/lib/crm/orders-store";
import * as dtdc from "@/lib/crm/dtdc";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "bad JSON" }, { status: 400 });
  }

  if (!authConfigured())
    return NextResponse.json({ ok: false, error: "INBOX_SECRET not set" }, { status: 503 });
  if (!authOk(body?.key ?? keyFromRequest(req)))
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  const sourceOrderId = String(body?.sourceOrderId || "").trim();
  if (!sourceOrderId)
    return NextResponse.json({ ok: false, error: "sourceOrderId required" }, { status: 400 });

  const amount = Number(body?.amount);
  if (!Number.isFinite(amount) || amount <= 0)
    return NextResponse.json({ ok: false, error: "amount required (>0)" }, { status: 400 });

  const product = String(body?.product || "").trim();
  if (!product)
    return NextResponse.json({ ok: false, error: "product required" }, { status: 400 });

  const sku = String(body?.sku || "").trim();
  const paymentMode =
    String(body?.paymentMode || "COD").trim().toUpperCase() === "PREPAID" ? "PREPAID" : "COD";
  const refSuffix = String(body?.refSuffix ?? "2").replace(/\D/g, "") || "2";
  const newOrderId = String(body?.newOrderId || `${sourceOrderId}-${refSuffix}`).trim();
  const doRecord = body?.record !== false;
  const doSend = body?.send === true;

  const src = await ordersStore.getOrder(sourceOrderId);
  if (!src)
    return NextResponse.json(
      { ok: false, error: `source order ${sourceOrderId} not found in store` },
      { status: 404 }
    );

  const effSku = sku || src.dCode || "";
  const items = [{ name: product, sku: effSku, quantity: 1, price: amount }];

  // Shipment input for dtdc.createShipment — SAME shape assign-courier builds, but with
  // the exchange product + amount instead of the stored ones. refSuffix makes the
  // reference VJ-#<source>-<suffix> so DTDC doesn't reject a reused consignment ref.
  const input: any = {
    orderId: sourceOrderId,
    refSuffix,
    orderGuid: src.orderGuid,
    name: src.name,
    phone: src.phone,
    altPhone: src.altPhone,
    email: src.email,
    amount,
    paymentMode,
    product,
    dCode: effSku,
    address: src.address,
    items,
  };

  const preview = {
    reference: `VJ-#${sourceOrderId}-${refSuffix}`,
    customer: src.name,
    phone: src.phone,
    address: src.address,
    product,
    sku: effSku,
    paymentMode,
    codAmount: paymentMode === "COD" ? amount : 0,
    willRecordAs: doRecord ? newOrderId : "(not recorded)",
    action: doSend ? "BOOK NOW — this generates a real AWB (charge!)" : "DRY RUN (nothing booked)",
  };

  if (!doSend) {
    return NextResponse.json({ ok: true, dryRun: true, preview });
  }

  const res: any = await dtdc.createShipment(input);
  if (!res?.ok)
    return NextResponse.json(
      { ok: false, error: res?.error || "dtdc book failed", raw: res?.raw || res?.data || null, preview },
      { status: 502 }
    );

  let recorded: string | null = null;
  if (doRecord) {
    await ordersStore.recordOrder({
      orderId: newOrderId,
      orderGuid: src.orderGuid,
      name: src.name,
      phone: src.phone,
      email: src.email,
      product,
      dCode: effSku,
      qty: 1,
      items,
      sellingPrice: amount,
      paymentMode,
      address: src.address,
    });
    await ordersStore.updateOrder(newOrderId, {
      courier: "dtdc",
      courierService: res.courierName || "",
      courierOrderId: res.courierOrderId || `VJ-#${sourceOrderId}-${refSuffix}`,
      awb: res.awb || "",
      trackingUrl: res.trackingUrl || "",
      status: "dispatched",
      statusAt: Date.now(),
      ...(res.finance ? { dtdcFinance: res.finance } : {}),
      source: "dtdc-reship",
    });
    recorded = newOrderId;
  }

  return NextResponse.json({
    ok: true,
    dryRun: false,
    awb: res.awb,
    trackingUrl: res.trackingUrl,
    courierOrderId: res.courierOrderId,
    reference: `VJ-#${sourceOrderId}-${refSuffix}`,
    recordedAs: recorded,
    finance: res.finance || null,
    preview,
  });
}
