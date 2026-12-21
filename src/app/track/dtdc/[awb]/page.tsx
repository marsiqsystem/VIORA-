// Public, no-login DTDC tracking page — the Viora-branded equivalent of Velocity's
// branded tracker. Customer taps the WhatsApp link and sees, for their AWB:
// current stage, expected delivery ("kab aayega"), latest location ("kahan pohcha"),
// and the full scan history. Pulls LIVE from DTDC's own Track API (dtdc.trackShipment)
// — never Aftership. Shows ONLY shipment scans (AWB + status), no customer PII, so
// it is safe to be public. Degrades gracefully if the courier API is unreachable.

import type { Metadata } from "next";
import * as dtdc from "@/lib/crm/dtdc";
import * as ordersStore from "@/lib/crm/orders-store";
import { estimateDeliveryDate } from "@/lib/crm/dtdc-rates";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Track your order • Viora Jewels",
  robots: { index: false, follow: false },
};

// ---- palette (from globals.css design system) ----
const C = {
  ink: "#1A1410",
  ruby: "#9B1B30",
  rubyDeep: "#5A0A18",
  gold: "#C9A66B",
  bg: "#F8F8F8",
  card: "#FFFFFF",
  border: "#E5E5E5",
  muted: "#5C5450",
  light: "#7A716C",
  green: "#22c55e",
  amber: "#f59e0b",
  red: "#ef4444",
};

const STAGES = ["Booked", "Shipped", "Out for Delivery", "Delivered"] as const;

// DTDC raw status -> {stageIndex, label, tone}. RTO/cancel handled as a special row.
function interpret(rawStatus: string | null | undefined) {
  const norm = dtdc.normalizeStatus(rawStatus);
  switch (norm) {
    case "DELIVERED":
      return { stage: 3, label: "Delivered", tone: C.green, done: true };
    case "OUT_FOR_DELIVERY":
      return { stage: 2, label: "Out for delivery", tone: C.amber, done: false };
    case "UNDELIVERED":
      return { stage: 2, label: "Delivery attempted — will retry", tone: C.amber, done: false };
    case "RTO":
      return { stage: 1, label: "Returning to sender", tone: C.red, done: false, rto: true };
    case "CANCELLED":
      return { stage: 0, label: "Cancelled", tone: C.red, done: false, rto: true };
    case "DISPATCHED":
      return { stage: 1, label: "In transit", tone: C.ruby, done: false };
    default:
      return { stage: 0, label: "Booked", tone: C.ruby, done: false };
  }
}

// DTDC dates arrive as "DDMMYYYY HHMM" (Indian format, e.g. "17122026 1433"),
// sometimes with - or / separators. Also tolerate YYYYMMDD. Prettify; else show raw.
function prettyDate(raw: string): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  const parts = s.split(/\s+/);
  const dpart = (parts[0] || "").replace(/[^0-9]/g, "");
  const tpart = (parts[1] || "").replace(/[^0-9]/g, "");
  if (dpart.length !== 8) return s; // unknown format — show as-is

  let d: string, mo: string, y: string;
  if (Number(dpart.slice(0, 2)) > 31) {
    // YYYYMMDD
    y = dpart.slice(0, 4);
    mo = dpart.slice(4, 6);
    d = dpart.slice(6, 8);
  } else {
    // DDMMYYYY (DTDC default)
    d = dpart.slice(0, 2);
    mo = dpart.slice(2, 4);
    y = dpart.slice(4, 8);
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mon = months[Number(mo) - 1] || mo;
  let out = `${Number(d)} ${mon} ${y}`;
  if (tpart.length === 4) {
    let h = Number(tpart.slice(0, 2));
    const mm = tpart.slice(2, 4);
    const ap = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    out += `, ${h}:${mm} ${ap}`;
  }
  return out;
}

// Format an epoch (ms) as "26 Dec 2026" — for our own delivery estimate.
function fmtEdd(ms: number): string {
  const d = new Date(Number(ms) || Date.now());
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

// Parse a DTDC scan datetime ("DDMMYYYY HHMM", also YYYYMMDD) to an epoch (ms) for
// sorting merged scans. Returns 0 when unparseable.
function epochOf(raw: string): number {
  const s = String(raw || "").trim();
  if (!s) return 0;
  const parts = s.split(/\s+/);
  const dpart = (parts[0] || "").replace(/[^0-9]/g, "");
  const tpart = (parts[1] || "").replace(/[^0-9]/g, "");
  if (dpart.length !== 8) return 0;
  let y: number, mo: number, d: number;
  if (Number(dpart.slice(0, 2)) > 31) {
    y = +dpart.slice(0, 4); mo = +dpart.slice(4, 6); d = +dpart.slice(6, 8);
  } else {
    d = +dpart.slice(0, 2); mo = +dpart.slice(2, 4); y = +dpart.slice(4, 8);
  }
  const hh = tpart.length >= 2 ? +tpart.slice(0, 2) : 0;
  const mm = tpart.length >= 4 ? +tpart.slice(2, 4) : 0;
  const t = new Date(y, mo - 1, d, hh, mm).getTime();
  return Number.isFinite(t) ? t : 0;
}

// Status ranking so the current stage reflects the FURTHEST truth across sources.
const STATUS_RANK: Record<string, number> = {
  DELIVERED: 5, RTO: 4, CANCELLED: 4, OUT_FOR_DELIVERY: 3, UNDELIVERED: 3, DISPATCHED: 2, OTHER: 0,
};

export default async function DtdcTrackPage({ params }: { params: { awb: string } }) {
  const awb = String(params.awb || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 24);

  // Pull LIVE from DTDC AND read the scans our push webhook already stored for this
  // AWB, then merge — so the customer always sees the furthest-along truth, even when
  // DTDC's slower pull Track API hasn't published a scan it already pushed us. Both
  // sources are best-effort; the page still renders if either is empty.
  let result: any = { ok: false };
  try {
    result = await dtdc.trackShipment(awb);
  } catch {
    result = { ok: false };
  }
  let stored: any[] = [];
  try {
    stored = await ordersStore.getCourierScans(awb);
  } catch {
    stored = [];
  }
  // Our own zone-aware delivery estimate, stored when the order was booked on DTDC
  // (present only for orders booked after this was added). Used as a fallback when
  // DTDC hasn't published its own expected-delivery date yet.
  let storedEdd: any = null;
  try {
    storedEdd = await ordersStore.getDtdcEdd(awb);
  } catch {
    storedEdd = null;
  }

  const pullRows = result?.ok && Array.isArray(result.activities) ? result.activities : [];
  const seen = new Set<string>();
  const activities = [
    ...stored.map((s: any) => ({
      activity: s.activity || s.rawStatus || s.status || "",
      location: s.location || "",
      date: s.date || "",
      _raw: s.rawStatus || s.status || s.activity || "",
      _ts: Number(s.ts) || 0,
    })),
    ...pullRows.map((a: any) => ({
      activity: a.activity || "",
      location: a.location || "",
      date: a.date || "",
      _raw: a.activity || "",
      _ts: 0,
    })),
  ]
    .filter((a) => a && (a.activity || a.location || a.date))
    .map((a) => ({ ...a, _sort: epochOf(a.date) || a._ts || 0 }))
    .filter((a) => {
      // De-dupe: the same scan can arrive from both the push store and the live pull.
      const key = `${dtdc.normalizeStatus(a._raw)}|${String(a.date).replace(/[^0-9]/g, "")}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((x, y) => (y._sort || 0) - (x._sort || 0));

  const latest = activities[0] || null;

  // Current stage = the FURTHEST status across every source, so a pushed RTO/Delivered
  // shows even if the live pull still says "in transit". The timeline never rewinds.
  let bestRaw: any = result?.status || latest?.activity || null;
  let bestRank = STATUS_RANK[dtdc.normalizeStatus(bestRaw)] ?? -1;
  for (const c of [result?.status, ...activities.map((a) => a._raw)]) {
    if (!c) continue;
    const r = STATUS_RANK[dtdc.normalizeStatus(c)] ?? 0;
    if (r > bestRank) { bestRank = r; bestRaw = c; }
  }
  const info = interpret(bestRaw);

  // Expected delivery ("kab aayega"), in priority order so we show something useful
  // from the moment the parcel is booked, yet never over-promise:
  //   1) DTDC's OWN published EDD — a firm date ("Expected delivery: 26 Dec 2026").
  //   2) our estimate stored at booking (zone-aware) — "Expected delivery by <date>".
  //   3) a generic surface estimate from the first scan date — covers parcels booked
  //      before (2) existed, so they still show an estimate.
  // Hidden once the parcel is delivered / returning (the date is moot then), and a
  // stale estimate already in the past is suppressed so we never show a bygone date.
  const eddDisplay: { text: string; estimated: boolean } | null = (() => {
    if (info.done || info.rto) return null; // delivered / RTO — no "expected" date
    if (result?.edd) return { text: prettyDate(result.edd), estimated: false };
    const notPast = (ms: number) => Number(ms) > Date.now() - 24 * 60 * 60 * 1000;
    if (storedEdd?.eddText && (!storedEdd.eddMs || notPast(storedEdd.eddMs))) {
      return { text: storedEdd.eddText, estimated: true };
    }
    // Generic fallback: first (oldest) scan date + a conservative surface window.
    const firstScan = activities.length ? activities[activities.length - 1] : null;
    const startMs = firstScan ? epochOf(firstScan.date) || firstScan._ts || 0 : 0;
    if (startMs) {
      const est = estimateDeliveryDate(startMs, {}, "ground");
      if (notPast(est.ms)) return { text: fmtEdd(est.ms), estimated: true };
    }
    return null;
  })();

  return (
    <main style={{ background: C.bg, minHeight: "100vh", padding: "32px 16px", color: C.ink }}>
      <div style={{ maxWidth: 560, margin: "0 auto" }}>
        {/* Brand header */}
        <div style={{ textAlign: "center", marginBottom: 24 }}>
          <div style={{ fontSize: 26, fontWeight: 700, letterSpacing: "0.18em", color: C.ink }}>VIORA</div>
          <div style={{ fontSize: 11, letterSpacing: "0.34em", color: C.gold, marginTop: 2 }}>JEWELS</div>
        </div>

        {/* Status card */}
        <section
          style={{
            background: C.card,
            border: `1px solid ${C.border}`,
            borderRadius: 18,
            padding: "24px 22px",
            boxShadow: "0 8px 30px rgba(26,20,16,0.06)",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <div>
              <div style={{ fontSize: 12, color: C.light, letterSpacing: "0.05em" }}>DTDC • Consignment</div>
              <div style={{ fontSize: 18, fontWeight: 700, fontFamily: "monospace", letterSpacing: "0.04em" }}>{awb}</div>
            </div>
            <span
              style={{
                background: info.tone,
                color: "#fff",
                fontSize: 13,
                fontWeight: 600,
                padding: "7px 14px",
                borderRadius: 999,
                whiteSpace: "nowrap",
              }}
            >
              {info.label}
            </span>
          </div>

          {/* "kab aayega" + "kahan pohcha" */}
          <div style={{ marginTop: 16, display: "grid", gap: 10 }}>
            {eddDisplay && (
              <div style={{ fontSize: 14 }}>
                <span style={{ color: C.light }}>Expected delivery{eddDisplay.estimated ? " by" : ""}: </span>
                <strong>{eddDisplay.text}</strong>
                {eddDisplay.estimated && (
                  <span style={{ color: C.light, fontSize: 12 }}> (estimated)</span>
                )}
              </div>
            )}
            {latest && (latest.location || latest.activity) && (
              <div style={{ fontSize: 14 }}>
                <span style={{ color: C.light }}>Latest update: </span>
                <strong>{latest.activity || "In transit"}</strong>
                {latest.location ? ` — ${latest.location}` : ""}
              </div>
            )}
          </div>

          {/* Progress stepper */}
          {!info.rto && (
            <div style={{ display: "flex", marginTop: 24 }}>
              {STAGES.map((label, i) => {
                const reached = i <= info.stage;
                const current = i === info.stage && !info.done;
                return (
                  <div key={label} style={{ flex: 1, textAlign: "center", position: "relative" }}>
                    {i > 0 && (
                      <div
                        style={{
                          position: "absolute",
                          top: 9,
                          left: "-50%",
                          width: "100%",
                          height: 3,
                          background: i <= info.stage ? C.ruby : C.border,
                        }}
                      />
                    )}
                    <div
                      style={{
                        position: "relative",
                        width: 20,
                        height: 20,
                        borderRadius: "50%",
                        margin: "0 auto",
                        background: reached ? C.ruby : C.card,
                        border: `3px solid ${reached ? C.ruby : C.border}`,
                        boxShadow: current ? `0 0 0 4px rgba(155,27,48,0.18)` : "none",
                      }}
                    />
                    <div style={{ fontSize: 11, marginTop: 7, color: reached ? C.ink : C.light, fontWeight: reached ? 600 : 400 }}>
                      {label}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Scan history */}
        <section
          style={{
            background: C.card,
            border: `1px solid ${C.border}`,
            borderRadius: 18,
            padding: "22px 22px",
            marginTop: 16,
          }}
        >
          <h2 style={{ fontSize: 14, fontWeight: 700, margin: "0 0 16px", letterSpacing: "0.04em" }}>Shipment history</h2>
          {activities.length === 0 ? (
            <p style={{ fontSize: 14, color: C.muted, margin: 0, lineHeight: 1.6 }}>
              Your order is on its way. Fresh scan updates appear here within a few hours of each
              movement — please check back soon.
            </p>
          ) : (
            <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
              {activities.map((a, i) => (
                <li key={i} style={{ display: "flex", gap: 12, paddingBottom: i === activities.length - 1 ? 0 : 16 }}>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
                    <div
                      style={{
                        width: 11,
                        height: 11,
                        borderRadius: "50%",
                        marginTop: 4,
                        background: i === 0 ? C.ruby : C.gold,
                      }}
                    />
                    {i !== activities.length - 1 && <div style={{ flex: 1, width: 2, background: C.border, marginTop: 2 }} />}
                  </div>
                  <div style={{ paddingBottom: 2 }}>
                    <div style={{ fontSize: 14, fontWeight: i === 0 ? 700 : 500, color: C.ink }}>
                      {a.activity || "Update"}
                    </div>
                    <div style={{ fontSize: 12.5, color: C.light, marginTop: 2 }}>
                      {[a.location, prettyDate(a.date)].filter(Boolean).join(" • ")}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>

        {/* Help footer */}
        <div style={{ textAlign: "center", marginTop: 22, fontSize: 13, color: C.muted }}>
          Need help?{" "}
          <a href="https://viorajewel.in/contact" style={{ color: C.ruby, fontWeight: 600, textDecoration: "none" }}>
            Contact us
          </a>
        </div>
      </div>
    </main>
  );
}
