// COD ELIGIBILITY POLICY — decides, per order, whether Cash-on-Delivery is
// offered or the customer is pushed to prepaid-only. Built on two signals:
//
//   1. AREA RTO risk      (rtoRisk.areaRisk — baked from order history, granular
//                          pincode -> city -> state, so a good customer in a bad
//                          CITY isn't punished when their PINCODE is fine).
//   2. THIS customer's own history (runtime Wix/orders-store lookup by phone).
//
// Owner's rules (2026-12-01):
//   - A proven-good returning customer (delivered before, never failed) KEEPS COD
//     even in a high-RTO area.  ("don't punish good customers")
//   - A customer who refused / RTO'd / cancelled before loses COD EVERYWHERE.
//   - Everyone else: COD only if their granular AREA RTO is below the threshold.
//
// Everything is best-effort and fail-OPEN on infra errors (a KV hiccup never
// blocks a sale) — but the whole gate is dark unless COD_GATE_ENABLED=1.

import { areaRisk } from "./rtoRisk";
import * as ordersStore from "./orders-store";

// COD gate is ACTIVE by default. Kill switch: set COD_GATE_OFF=1 to disable
// instantly (area/customer COD gating stops; everyone can use COD again).
export const codGateEnabled = () => String(process.env.COD_GATE_OFF || "").trim() !== "1";
// Surgical by design (owner 12-01): only "ekdum red" areas lose COD — the broad
// audience filtering is done upstream via green-zone ad targeting, not here. A
// proven-good customer keeps COD even in a red area; a prior refuser loses it
// anywhere. Default 0.80 ≈ the worst ~2% of COD areas (all of which historically
// failed). Retune with COD_RTO_BLOCK_THRESHOLD.
const threshold = () => {
  const t = Number(process.env.COD_RTO_BLOCK_THRESHOLD);
  return Number.isFinite(t) && t > 0 && t <= 1 ? t : 0.80;
};

const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);

// Which stored statuses count as a completed-bad vs good outcome.
const isBadStatus = (s) => /^(rto|cancel)/i.test(String(s || ""));
const isGoodStatus = (s) => /^deliver/i.test(String(s || ""));

/**
 * This phone's past-order outcomes from the dashboard order store. Best-effort:
 * returns a zeroed record if the store is unreachable (fail-open).
 * @returns {Promise<{known:boolean, orders:number, delivered:number, failed:number, pending:number, priorFail:boolean, provenGood:boolean}>}
 */
export async function getPhoneRtoHistory(phone) {
  const tail = last10(phone);
  const empty = { known: false, orders: 0, delivered: 0, failed: 0, pending: 0, priorFail: false, provenGood: false };
  if (tail.length !== 10 || !ordersStore.isConfigured?.()) return empty;
  try {
    const { orders } = await ordersStore.listOrders({ limit: 5000 });
    const mine = (orders || []).filter((o) => last10(o.phone) === tail || last10(o.waPhone) === tail);
    let delivered = 0, failed = 0, pending = 0;
    for (const o of mine) {
      if (isGoodStatus(o.status)) delivered++;
      else if (isBadStatus(o.status)) failed++;
      else pending++;
    }
    return {
      known: mine.length > 0,
      orders: mine.length,
      delivered, failed, pending,
      priorFail: failed >= 1,
      provenGood: delivered >= 1 && failed === 0,
    };
  } catch (e) {
    console.warn("[cod-policy] phone history lookup failed:", e?.message || e);
    return empty;
  }
}

/**
 * Decide COD eligibility. Pure given its inputs (fetch phoneHistory via
 * getPhoneRtoHistory first, or pass null to skip the per-customer layer).
 * @param {{pincode?:string, city?:string, state?:string}} address
 * @param {object|null} phoneHistory  result of getPhoneRtoHistory (optional)
 * @returns {{codAllowed:boolean, forcePrepaid:boolean, reason:string, message:string,
 *            area:object, threshold:number, phone:object|null}}
 */
export function decideCod(address = {}, phoneHistory = null) {
  const area = areaRisk(address);
  const T = threshold();
  const base = { area: { pct: area.pct, level: area.level, sample: area.sample, state: area.state, city: area.city, pincode: area.pincode }, threshold: T, phone: phoneHistory || null };

  // Gate off -> COD always allowed (dark mode).
  if (!codGateEnabled()) {
    return { codAllowed: true, forcePrepaid: false, reason: "gate-off", message: "", ...base };
  }

  // 1. Serial refuser / prior non-receipt -> prepaid only, everywhere.
  if (phoneHistory && phoneHistory.priorFail) {
    return { codAllowed: false, forcePrepaid: true, reason: "prior-order-not-received",
      message: "A previous order on this number was returned, so this order is online-payment only. Pay now and enjoy free delivery + extra savings.", ...base };
  }

  // 2. Proven-good returning customer -> keep COD even in a risky area.
  if (phoneHistory && phoneHistory.provenGood) {
    return { codAllowed: true, forcePrepaid: false, reason: "trusted-returning-customer", message: "", ...base };
  }

  // 3. New / unknown / mixed -> gate on the granular AREA RTO.
  if (area.rate >= T) {
    return { codAllowed: false, forcePrepaid: true, reason: "high-rto-area",
      message: "Cash on delivery isn't available for your area right now. Pay online to place your order — free delivery and extra savings included.", ...base };
  }

  // 4. Low-risk area, no bad history -> COD allowed.
  return { codAllowed: true, forcePrepaid: false, reason: "ok", message: "", ...base };
}

/** Convenience: fetch this phone's history and decide in one call. */
export async function assessCodEligibility(address = {}, phone = "") {
  const phoneHistory = codGateEnabled() ? await getPhoneRtoHistory(phone) : null;
  return decideCod(address, phoneHistory);
}
