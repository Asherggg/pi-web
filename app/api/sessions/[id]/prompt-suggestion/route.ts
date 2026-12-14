import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { suggestNextPrompt } from "@/lib/prompt-suggestion";
import { hasJsonContentType } from "@/lib/request-security";
import { getLiveRpcSession } from "@/lib/rpc-manager";

// A suggestion is optional. Never start a session, change its model or submit a prompt.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!hasJsonContentType(request)) return new Response(null, { status: 415 });
  const body = await request.json().catch(() => null);
  const replyId = body?.replyId;
  if (typeof replyId !== "string" || !replyId || replyId.length > 128) return new Response(null, { status: 400 });

  const empty = (reason: string) => new Response(null, { status: 204, headers: { "X-Pi-Suggestion": reason } });
  const rpc = getLiveRpcSession(id);
  if (!rpc || request.signal.aborted) return empty("skipped");
  const current = () => getLiveRpcSession(id) === rpc && rpc.canSuggestPrompt(replyId);
  const result = await suggestNextPrompt(rpc.inner as unknown as AgentSession, replyId, {
    current,
    signal: request.signal,
    onUsage: (leafId) => rpc.announceSuggestionUsage(replyId, leafId),
    onFailure: (failure) => rpc.recordSuggestionFailure(failure),
  });
  if (!current() || request.signal.aborted) return empty("skipped");
  return "suggestion" in result ? Response.json(result) : empty(result.reason);
}
