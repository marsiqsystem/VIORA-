// DTDC PUSH tracking -> WhatsApp + storefront tracking automation. STATELESS.
//
// Give DTDC this URL for the Push API (Tracking Status) against our customer code:
//   https://<site>/api/dtdc-webhook
// DTDC POSTs incremental scan events (every ~30 min on change). If a shared token
// is configured, set DTDC_WEBHOOK_SECRET and have DTDC send it as the x-api-key
// header (or ?token=) — verifyWebhook accepts everything until that env is set, so
// DTDC's save/test probe never fails.
//
//   DISPATCHED       -> order_dispatched_v1   (WF1)  [+ store status "dispatched"]
//   OUT_FOR_DELIVERY -> out_for_delivery_v1   (WF2)  [+ store status "out_for_delivery"]
//   DELIVERED        -> order_delivered_v1    (WF3)  [+ markDelivered on Wix, review queue]
//   UNDELIVERED      -> delivery_reattempt_cod_v1 (COD only, deduped)
//   RTO / CANCELLED  -> cancellation message (deduped, shared KV key)
//
// Mirrors ithink-webhook / velocity-webhook so all couriers behave identically. The
// customer (name/phone/product) is NOT in the webhook — we recover it from Wix by
// the order reference DTDC echoes back (strRefNo = our "VJ-#<number>"), or by AWB
// (strShipmentNo) as a fallback.

import { NextRequest, NextResponse } from "next/server";
import * as dtdc from "@/lib/crm/dtdc";
import { rtoChargeFor } from "@/lib/crm/dtdc-rates";
import * as wix from "@/lib/crm/wix";
import * as notify from "@/lib/crm/notify";
import * as ordersStore from "@/lib/crm/orders-store";
import * as idempotency from "@/lib/crm/idempotency";
import * as reviewQueue from "@/lib/crm/reviewQueue";
import { dispatchCancellationOnce } from "@/lib/crm/cancel";
import { dispatchReattemptOnce } from "@/lib/crm/reattempt";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Health check — DTDC/browser GET confirms the endpoint is deployed; the webhook
// itself only handles POST (DTDC's push is POST-only).
export async function GET() {
  return NextResponse.json({
    ok: true,
    endpoint: "dtdc-webhook",
    method: "POST",
    message: "DTDC push tracking webhook is live. Send status updates via POST.",
  });
}

// Send a template AT MOST ONCE per (order, flag). Atomic-KV dedupe — couriers fire
// multiple events per milestone. Claim-before-send; release on dry-run/failure so a
// real retry can still deliver. FAIL-OPEN: a KV outage lets the message through.
async function dispatchOnce(order: any, flagKey: string, sendFn: (o: any) => Promise<any>) {
  const orderId = order.orderId || order.orderGuid;
  const key = `${flagKey}:${orderId}`;
  const claim = await idempotency.claimOnce(key);
  if (!claim.claimed) {
    console.log(`[dtdc-webhook] ${flagKey} already sent for ${orderId} — skip (idempotent).`);
    return;
  }
  const result = await sendFn(order);
  if (result.ok && !result.dryRun) {
    console.log(`[dtdc-webhook] ${flagKey} sent for ${orderId}.`);
    return;
  }
  await idempotency.release(key);
  if (!result.ok) {
    console.error(`[dtdc-webhook] ${flagKey} FAILED:`, result.error);
  } else {
    console.log(`[dtdc-webhook] ${flagKey} DRY RUN for ${orderId} (claim released).`);
  }
}

export async function POST(req: NextRequest) {
  // OPEN ACCESS: DTDC's save/test probe may reach us without the token, so we
  // ALWAYS answer 200 but only PROCESS a request whose token matches
  // DTDC_WEBHOOK_SECRET (verifyWebhook accepts everything until that env is set).
  const token = req.headers.get("x-api-key") || new URL(req.url).searchParams.get("token");
  if (!dtdc.verifyWebhook(token)) {
    // Only reached when a WRONG token is explicitly supplied — genuine DTDC pushes
    // (which carry no token) are accepted so every scan event is processed.
    console.log("[dtdc-webhook] acked (WRONG token supplied) — not processed.");
    return new NextResponse(null, { status: 200 });
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    /* empty body */
  }

  try {
    const { references, awb, status, rawStatus, remarks, attempt, activityDesc, location, scanDate } =
      dtdc.parseStatusWebhook(body);
    console.log(
      `[dtdc-webhook] status=${rawStatus} -> ${status} refs=[${references.join(",") || "-"}] awb=${awb || "-"}${remarks ? ` remarks=${remarks}` : ""}`
    );

    // Record this scan to the public-timeline store (keyed by AWB) BEFORE any early
    // return — so the Viora tracking page reflects it the instant DTDC pushes it,
    // even when DTDC's slower pull Track API hasn't published the scan yet, and even
    // for scans we don't send a WhatsApp for.
    if (awb) {
      await ordersStore.appendCourierScan(awb, {
        rawStatus,
        status,
        activity: activityDesc || rawStatus || status,
        location,
        date: scanDate,
        remarks,
      });
    }

    if (status === "OTHER") return new NextResponse(null, { status: 200 });

    // Recover the customer from Wix: our order number (echoed as "VJ-#<number>"),
    // then the AWB.
    let order: any = null;
    for (const ref of references) {
      order = (await wix.findOrderByNumber(ref)) || (await wix.getOrder(ref));
      if (order) break;
    }
    if (!order && awb) order = await wix.findOrderByAwb(awb);
    if (!order) {
      console.warn(`[dtdc-webhook] no Wix order (refs=[${references.join(",")}], awb=${awb}) — cannot message.`);
      return new NextResponse(null, { status: 200 });
    }

    if (awb && !order.awb) order.awb = awb;
    // Tracking link for the dispatched WhatsApp ({{3}}). DTDC push carries no URL,
    // so point to OUR OWN Viora-branded DTDC tracker (/track/dtdc/<awb>) — it pulls
    // live scans from DTDC's Track API. Never Aftership (sparse/laggy, third-party
    // branded), and never let notify.js fall back to the Velocity-branded default
    // (a dead link for a DTDC AWB).
    if (!order.trackingUrl && awb) {
      const site = (process.env.NEXT_PUBLIC_SITE_URL || "https://viorajewel.in").replace(/\/$/, "");
      order.trackingUrl = `${site}/track/dtdc/${awb}`;
    }

    // Persist courier truth to the dashboard store so /orders/[id] advances with the
    // WhatsApp updates instead of staying stuck at "Confirmed". Best-effort.
    await ordersStore.applyCourierStatus(order.orderId, status, {
      awb: order.awb,
      trackingUrl: order.trackingUrl,
      courier: "dtdc",
    });

    if (status === "DISPATCHED") {
      await dispatchOnce(order, "wa_dispatched_sent", notify.sendDispatched);
    } else if (status === "OUT_FOR_DELIVERY") {
      await dispatchOnce(order, "wa_wf2_sent", notify.sendOutForDelivery);
    } else if (status === "DELIVERED") {
      await wix.markDelivered(order.orderGuid || order.orderId, Date.now());
      await dispatchOnce(order, "wa_wf3_sent", notify.sendDelivered);
      await reviewQueue.enqueueDelivered(order, Date.now());
    } else if (status === "UNDELIVERED") {
      // Failed delivery attempt (NDR) — COD re-attempt message. Prepaid skipped
      // inside dispatchReattemptOnce.
      await dispatchReattemptOnce(order, attempt);
    } else if (status === "RTO") {
      await reviewQueue.dequeue(order.orderId);
      // Record the RTO charge (= forward charge, per contract) onto the stored
      // finance block so the return cost is captured for the sales-report Excel.
      // Idempotent: skip if we already stamped an RTO charge.
      try {
        const rec: any = await ordersStore.getOrder(order.orderId);
        const fin = rec?.dtdcFinance;
        if (fin && !fin.rtoAt) {
          await ordersStore.updateOrder(order.orderId, { dtdcFinance: { ...fin, ...rtoChargeFor(fin) } });
        }
      } catch (e) {
        console.warn("[dtdc-webhook] RTO charge record skipped:", (e as any)?.message || e);
      }
      await dispatchCancellationOnce(order);
    } else if (status === "CANCELLED") {
      await dispatchCancellationOnce(order);
    }
  } catch (err) {
    console.error("[dtdc-webhook] processing error:", err);
  }
  return new NextResponse(null, { status: 200 });
}
