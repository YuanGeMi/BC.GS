import { type NextRequest, type NextResponse } from "next/server";

import { auth } from "@/lib/auth/auth";

/** Validate the database session and copy any refreshed cookies onto the response. */
export async function applyAuthSession(
  request: NextRequest,
  response: NextResponse,
) {
  try {
    const url = new URL("/api/auth/get-session", request.nextUrl.origin);
    const session = await auth.handler(
      new Request(url, { method: "GET", headers: request.headers }),
    );
    for (const cookie of session.headers.getSetCookie()) {
      response.headers.append("set-cookie", cookie);
    }
  } catch (error) {
    console.error("[proxy] session", error);
  }

  return response;
}
