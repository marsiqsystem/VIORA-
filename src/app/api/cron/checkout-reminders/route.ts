// Checkout reminders — triggered by a Vercel Cron (see vercel.json, every 15 min)
// AND opportunistically by live checkout traffic (/api/checkout-lead) so reminders
// still flow if the Vercel cron isn't firing. All logic lives in reminderSweep.
//
// Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`; we require it when the
// secret is configured so nobody else can trigger a blast.

import { NextRequest, NextResponse } from "next/server";
import { runReminderSweep } from "@/lib/crm/reminderSweep";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return new NextResponse("Unauthorized", { status: 401 });
  }
  const result = await runReminderSweep();
  return NextResponse.json({ ok: true, ...result });
}
