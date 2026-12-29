import { requireUser } from "@/lib/server/auth";
import { json, routeError } from "@/lib/server/http";
import { hasUnread } from "@/lib/server/messaging";

export async function GET() {
  try {
    const user = await requireUser();
    return json({ unread: await hasUnread(user.id) });
  } catch (error) { return routeError(error); }
}
