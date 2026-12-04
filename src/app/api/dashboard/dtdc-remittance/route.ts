// DTDC REMITTANCE LEDGER — proper record of what DTDC owes/charges us per order.
//
// DTDC has no wallet: every charge (forward freight + COD fee + GST, plus the RTO
// charge on a return) is DEDUCTED from the COD cash it collects and remits back. So
// for each DTDC order this lists: COD collected, DTDC charges, and the NET remittance
// — the amount DTDC actually pays us (or that we owe, netted from other remittances).
// Use it to reconcile against DTDC's actual payout statement.
//
//   GET /api/dashboard/dtdc-remittance?key=<INBOX_SECRET>
//       -> { ok, count, totals, rows:[...] }
//   GET /api/dashboard/dtdc-remittance?key=<INBOX_SECRET>&format=csv
//       -> text/csv download (drop straight into the master sales-report Excel)
//
// Optional filters: &status=delivered|rto|pending  &from=YYYY-MM-DD  &to=YYYY-MM-DD
//
// Protected by INBOX_SECRET (same passcode as the rest of the dashboard).

import { NextRequest, NextResponse } from "next/server";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";
import * as ordersStore from "@/lib/crm/orders-store";
import { netRemittanceFor } from "@/lib/crm/dtdc-rates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const dateStr = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : "");
const csvCell = (v: any) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function GET(req: NextRequest) {
  if (!authConfigured())
    return NextResponse.json({ ok: false, error: "INBOX_SECRET not set" }, { status: 503 });
  if (!authOk(keyFromRequest(req)))
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  if (!ordersStore.isConfigured())
    return NextResponse.json({ ok: false, error: "KV store not configured" }, { status: 503 });

  const sp = req.nextUrl.searchParams;
  const statusFilter = (sp.get("status") || "").toLowerCase().trim();
  const from = sp.get("from") || "";
  const to = sp.get("to") || "";
  const fromMs = from ? Date.parse(from) : 0;
  const toMs = to ? Date.parse(to) + 86_399_999 : 0; // inclusive end-of-day

  // Pull everything, then keep only DTDC-shipped orders.
  const { orders } = await ordersStore.listOrders({ limit: 100000, offset: 0 });
  let dtdc = (orders || []).filter((o: any) => String(o.courier || "").toLowerCase() === "dtdc");

  if (fromMs) dtdc = dtdc.filter((o: any) => (o.createdAt || 0) >= fromMs);
  if (toMs) dtdc = dtdc.filter((o: any) => (o.createdAt || 0) <= toMs);

  const rows = dtdc
    .map((o: any) => {
      const fin = o.dtdcFinance || {};
      const rem = netRemittanceFor(
        { ...fin, paymentMode: fin.paymentMode || o.paymentMode },
        o.status
      );
      return {
        orderId: o.orderId,
        awb: o.awb || "",
        date: dateStr(o.createdAt),
        name: o.name || "",
        pincode: o.address?.postalCode || "",
        zone: fin.zoneLabel || "",
        service: fin.serviceLabel || (fin.service === "air" ? "DTDC Air" : fin.service ? "DTDC Ground" : ""),
        paymentMode: rem.paymentMode,
        status: o.status || "",
        orderValue: r2(o.sellingPrice),
        codCollected: rem.codCollected,
        forwardCharge: rem.forwardCharge,
        rtoCharge: rem.rtoCharge,
        totalCharges: rem.totalCharges,
        netRemittance: rem.net,
        settlement: rem.state, // receivable | payable | pending | cancelled | none
        received: o.paymentReceived || "", // owner marks "yes" when DTDC actually pays
      };
    })
    .filter((row) => {
      if (!statusFilter) return true;
      if (statusFilter === "pending") return row.settlement === "pending";
      if (statusFilter === "delivered") return row.status === "delivered";
      if (statusFilter === "rto") return row.status === "rto";
      return row.status === statusFilter;
    })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // newest first

  const totals = {
    orders: rows.length,
    delivered: rows.filter((r) => r.status === "delivered").length,
    rto: rows.filter((r) => r.status === "rto").length,
    pending: rows.filter((r) => r.settlement === "pending").length,
    codCollected: r2(rows.reduce((s, r) => s + r.codCollected, 0)),
    totalCharges: r2(rows.reduce((s, r) => s + r.totalCharges, 0)),
    // Net DTDC should pay us across all orders (negative = we owe, netted from COD):
    netRemittance: r2(rows.reduce((s, r) => s + r.netRemittance, 0)),
    // Still-to-receive from delivered COD orders DTDC hasn't paid out yet:
    receivableOpen: r2(
      rows
        .filter((r) => r.settlement === "receivable" && String(r.received).toLowerCase() !== "yes")
        .reduce((s, r) => s + r.netRemittance, 0)
    ),
  };

  if ((sp.get("format") || "").toLowerCase() === "csv") {
    const headers = [
      "Date", "Order #", "AWB", "Customer", "Pincode", "Zone", "Service",
      "Pay Mode", "Status", "Order Value", "COD Collected", "Forward Charge",
      "RTO Charge", "Total Charges", "Net Remittance", "Settlement", "Received?",
    ];
    const lines = [headers.join(",")];
    for (const r of rows) {
      lines.push(
        [
          r.date, r.orderId, r.awb, r.name, r.pincode, r.zone, r.service,
          r.paymentMode, r.status, r.orderValue, r.codCollected, r.forwardCharge,
          r.rtoCharge, r.totalCharges, r.netRemittance, r.settlement, r.received,
        ].map(csvCell).join(",")
      );
    }
    // Totals footer
    lines.push("");
    lines.push(
      ["TOTALS", `${totals.orders} orders`, "", "", "", "", "", "", `${totals.delivered} dlv / ${totals.rto} rto`, "", totals.codCollected, "", "", totals.totalCharges, totals.netRemittance, `open ₹${totals.receivableOpen}`, ""]
        .map(csvCell)
        .join(",")
    );
    const csv = lines.join("\n");
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="dtdc-remittance-${dateStr(Date.now())}.csv"`,
      },
    });
  }

  return NextResponse.json({ ok: true, count: rows.length, totals, rows });
}
