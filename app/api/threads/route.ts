import { requireUser } from "@/lib/server/auth";
import { assertSameOrigin, json, routeError } from "@/lib/server/http";
import { createThread, listThreads } from "@/lib/server/messaging";
import { scheduleReply } from "@/lib/server/reply-dispatch";

export const runtime = "nodejs";
export const maxDuration = 120;

export async function GET(request: Request) {
  try {
    const user = await requireUser();
    const params = new URL(request.url).searchParams;
    return json(await listThreads(user.id, params.get("box"), params.get("cursor"), params.get("unread")));
  }
  catch (error) { return routeError(error); }
}
export async function POST(request: Request) {
  try {
    assertSameOrigin(request); const user = await requireUser();
    const detail = await createThread(user.id, await request.json());
    scheduleReply(detail, user.id);
    return json(detail, 201);
  }
  catch (error) { return routeError(error); }
}
