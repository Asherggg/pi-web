import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { suggestNextPrompt } from "@/lib/prompt-suggestion";
import { hasJsonContentType } from "@/lib/request-security";
import { getLiveRpcSession } from "@/lib/rpc-manager";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return reply(request, context, new URL(request.url).searchParams.get("replyId"), true);
}

export async function POST(request: Request, context: Context) {
  if (!hasJsonContentType(request)) return new Response(null, { status: 415 });
  const body = await request.json().catch(() => null);
  return reply(request, context, body?.replyId, false);
}

// Neither endpoint starts a session. Only a live POST may start a model request.
async function reply(request: Request, { params }: Context, replyId: unknown, readOnly: boolean) {
  const { id } = await params;
  if (typeof replyId !== "string" || !replyId || replyId.length > 128) return new Response(null, { status: 400 });

  const headers = { "Cache-Control": "private, no-store" };
  const empty = (reason: string) => new Response(null, { status: 204, headers: { ...headers, "X-Pi-Suggestion": reason } });
  const rpc = getLiveRpcSession(id);
  if (!rpc || request.signal.aborted) return empty("skipped");
  const current = () => getLiveRpcSession(id) === rpc && rpc.canSuggestPrompt(replyId);
  if (!current()) return empty("skipped");
  const native = rpc.nativeSuggestion(replyId);
  const result = native ? await native : await suggestNextPrompt(rpc.inner as unknown as AgentSession, replyId, {
    readOnly,
    current,
    signal: request.signal,
    onUsage: (leafId) => rpc.announceSuggestionUsage(replyId, leafId),
    onFailure: (failure) => rpc.recordSuggestionFailure(failure),
  });
  if (!current() || request.signal.aborted) return empty("skipped");
  return "suggestion" in result ? Response.json(result, { headers }) : empty(readOnly ? "skipped" : result.reason);
}
