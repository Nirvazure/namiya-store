import { requireUser } from "@/lib/server/auth";
import { json, routeError } from "@/lib/server/http";
import { threadDetail } from "@/lib/server/messaging";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireUser();
    const afterSeq = new URL(request.url).searchParams.get("afterSeq");
    return json(await threadDetail((await context.params).id, user.id, Number(afterSeq)));
  }
  catch (error) { return routeError(error); }
}
