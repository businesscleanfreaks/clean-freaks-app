import { NextResponse } from "next/server"
import { requireAuth } from "@/lib/auth"
import { secondLookList } from "@/lib/second-look"
import { logger } from "@/lib/logger"

export const dynamic = "force-dynamic"

/**
 * GET /api/second-look?month=yyyy-MM
 * The month's past visits worth a second look before invoicing or paying
 * cleaners (week 3 item 6). See lib/second-look.ts.
 */
export async function GET(request: Request) {
  try {
    await requireAuth()
    const month = new URL(request.url).searchParams.get("month") ?? ""
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return NextResponse.json({ error: "month must be yyyy-MM" }, { status: 400 })
    }
    return NextResponse.json({ month, items: await secondLookList(month) })
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
    logger.error("[second-look] failed", error)
    return NextResponse.json({ error: "Failed to load the second-look list" }, { status: 500 })
  }
}
