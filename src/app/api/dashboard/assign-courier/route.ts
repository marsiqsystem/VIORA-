// Assign a courier to an order from the dashboard picker.
//
//   POST /api/dashboard/assign-courier?key=<INBOX_SECRET>
//     body: { orderId, courier, ship?: boolean }
//   -> { ok, order }
//
// courier === "velocity": actually creates the order in Velocity — create-only by
//   default (lands in Velocity "New Orders", no AWB/wallet), or a full shipment
//   (AWB + label) when ship:true. The store is updated with courier + ids + status.
// courier === anything else (e.g. "ithink"): the API link is still PENDING, so we
//   only RECORD the chosen courier + status "created" so the operator can ship it
//   in that courier's own dashboard for now.

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as ordersStore from "@/lib/crm/orders-store";
import * as velocity from "@/lib/crm/velocity";
import * as shiprocket from "@/lib/crm/shiprocket";
import * as ithink from "@/lib/crm/ithink";
import * as dtdc from "@/lib/crm/dtdc";
import { processOrder } from "@/lib/crm/addressPipeline";
import { chooseRail } from "@/lib/crm/courierRouting";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  if (!authConfigured()) return NextResponse.json({ ok: false, error: "INBOX_SECRET not set" }, { status: 503 });
  if (!authOk(keyFromRequest(req))) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });

  let body: any = {};
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, error: "bad JSON" }, { status: 400 }); }
  const orderId = String(body?.orderId || "").trim();
  let courier = String(body?.courier || "").trim().toLowerCase();
  if (!orderId || !courier) return NextResponse.json({ ok: false, error: "orderId and courier required" }, { status: 400 });

  let order = await ordersStore.getOrder(orderId);
  if (!order) return NextResponse.json({ ok: false, error: "order not found in store" }, { status: 404 });

  // AUTO rail: owner's cascade — DTDC franchise (where it serves the pincode),
  // else Velocity, else iThink. Resolves to a concrete rail before anything is
  // created. Safe: with no DTDC coverage loaded this always picks Velocity, i.e.
  // exactly the previous behaviour.
  let routingReason = "";
  if (courier === "auto") {
    const r = chooseRail({ pincode: order.address?.postalCode });
    courier = r.rail;
    routingReason = r.reason;
  }

  // Couriers with a real API link: velocity, shiprocket, ithink and DTDC (our own
  // franchise, booked direct via the softdata API — no aggregator / wallet).
  const KNOWN = new Set(["velocity", "shiprocket", "ithink", "dtdc"]);

  // GUARANTEE the AI-enhanced address goes to the courier. Address formatting
  // normally happens async (on Wix ingest + the hourly cron), so an order shipped
  // before that ran — or whose format failed — could still carry the raw address.
  // Run the AI pipeline synchronously right before creating on the courier and use
  // its result: formatAddress is cached per order+fingerprint, so this is cheap
  // when it already ran. It only rewrites the address when the AI is confident
  // (route=ship + improved); a "call"-route address is left as-is (operator chose
  // to ship it). Best-effort — a formatter hiccup must never block the ship.
  if (KNOWN.has(courier)) {
    try {
      await processOrder(order, { apply: true });
      const refreshed = await ordersStore.getOrder(orderId);
      if (refreshed) order = refreshed;
    } catch (e) {
      console.warn(`[assign-courier] address enhance skipped for ${orderId}:`, (e as any)?.message || e);
    }
  }

  // Unknown couriers (e.g. a future one before its API is wired): just record
  // the choice so the operator can ship it in that courier's own dashboard.
  if (!KNOWN.has(courier)) {
    await ordersStore.updateOrder(orderId, { courier, routingReason, status: "created", statusAt: Date.now() });
    const updated = await ordersStore.getOrder(orderId);
    const note =
      courier === "dtdc"
        ? `Routed to your DTDC franchise${routingReason ? ` — ${routingReason}` : ""}. Book it in the DTDC portal (direct, no aggregator / wallet charge). Wire the DTDC booking API to auto-create here.`
        : `${courier} API link pending — order marked, ship it in ${courier} for now.`;
    return NextResponse.json({ ok: true, order: updated, rail: courier, routingReason, note });
  }

  // The line items to ship. Prefer the REAL breakdown persisted from the Wix
  // webhook (each product + its quantity) so the courier scales parcel weight and
  // dimensions correctly and shows every product with its price. Excel-backfilled
  // orders have no per-item data, so fall back to a single line reconstructed from
  // product + qty + total (still carries the right quantity for weight scaling).
  // Without this the assign path used to send items:undefined → every courier
  // treated it as 1 unit: weight/dims never scaled and multi-product orders
  // collapsed to a single line. This bug hit Velocity/Shiprocket too, not just iThink.
  const items = (
    Array.isArray(order.items) && order.items.length
      ? order.items
      : [
          {
            name: order.product || order.dCode || "Jewellery",
            sku: order.dCode || undefined,
            quantity: Number(order.qty) || 1,
            price: Number(order.sellingPrice) || 0,
          },
        ]
  ).map((it: any) => ({
    ...it,
    // Ship the REAL SKU. Prefer the item's own SKU (from Wix); when a line has
    // none, fall back to the order's D-code so the courier never gets a made-up
    // "SKU-1" (which showed up as "1"). Blank only if we truly have no code.
    sku: it?.sku || order.dCode || "",
  }));

  // iThink ONLY: which carrier the operator picked in the rate-compare table.
  // Passed straight through to iThink's add.json so the AWB is created on the
  // chosen courier (e.g. Shadowfax) instead of the fixed default (Delhivery).
  // These come from the compare option: `logistics` = its logistic_name,
  // `serviceType` = its logistic_service_type. Ignored by Velocity/Shiprocket.
  const chosenLogistics = String(body?.logistics || "").trim();
  const chosenServiceType = String(body?.serviceType || "").trim();

  // Build the shipment input from the stored order (same shape for all couriers).
  const input = {
    orderId: order.orderId,
    orderGuid: order.orderGuid,
    name: order.name,
    phone: order.phone,
    amount: order.sellingPrice,
    paymentMode: order.paymentMode,
    product: order.product || order.dCode,
    dCode: order.dCode,
    address: order.address,
    items,
    ...(chosenLogistics ? { logistics: chosenLogistics } : {}),
    ...(chosenServiceType ? { serviceType: chosenServiceType } : {}),
  };

  const carrier =
    courier === "shiprocket" ? shiprocket
    : courier === "ithink" ? ithink
    : courier === "dtdc" ? dtdc
    : velocity;
  // Velocity's create-only returns `velocityOrderId`; Shiprocket/iThink/DTDC `courierOrderId`.
  const orderIdOf = (r: any) => r?.courierOrderId ?? r?.velocityOrderId ?? "";

  if (body?.ship === true) {
    const res: any = await carrier.createShipment(input);
    if (!res.ok) return NextResponse.json({ ok: false, error: res.error || `${courier} ship failed`, raw: res.raw }, { status: 502 });
    await ordersStore.updateOrder(orderId, {
      courier,
      // The actual carrier the AWB was booked on (e.g. "shadowfax") — for iThink
      // this is the operator's chosen courier; blank for others.
      courierService: res.courierName || chosenLogistics || "",
      courierOrderId: orderIdOf(res),
      awb: res.awb || "",
      trackingUrl: res.trackingUrl || "",
      status: "dispatched",
      statusAt: Date.now(),
      // Freight: DTDC has no freight in its API response, so use the rate-card
      // estimate (res.finance.freightTotal); other couriers expose it in the raw.
      freight: res.finance?.freightTotal ?? pickFreight(res.raw) ?? order.freight ?? null,
      // DTDC financial breakdown (delivery/COD/GST + remittance owed, RTO filled
      // later) — recorded so it can be pulled into the master sales-report Excel.
      ...(res.finance ? { dtdcFinance: res.finance } : {}),
    });
  } else {
    const res: any = await carrier.createOrderOnly(input);
    if (!res.ok) return NextResponse.json({ ok: false, error: res.error || `${courier} create failed`, raw: res.raw }, { status: 502 });
    await ordersStore.updateOrder(orderId, {
      courier,
      courierOrderId: orderIdOf(res),
      // iThink's create-only already generates an AWB (no "New Orders" state), so
      // capture it here; Velocity/Shiprocket create-only leave these blank.
      awb: res.awb || "",
      trackingUrl: res.trackingUrl || "",
      status: res.awb ? "dispatched" : "created",
      statusAt: Date.now(),
    });
  }

  const updated = await ordersStore.getOrder(orderId);
  return NextResponse.json({ ok: true, order: updated, rail: courier, routingReason });
}

// Best-effort: dig a freight/shipping charge out of a Velocity API response.
function pickFreight(raw: any): number | null {
  const p = raw?.payload || raw || {};
  const cand = p.freight_charge ?? p.freight ?? p.shipping_charge ?? p.total_freight ?? p.charges;
  const n = Number(cand);
  return Number.isFinite(n) && n > 0 ? n : null;
}
