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

  const rpc = getLiveRpcSession(id);
  if (!rpc || request.signal.aborted) return new Response(null, { status: 204 });
  const current = () => getLiveRpcSession(id) === rpc && rpc.canSuggestPrompt(replyId);
  const suggestion = await suggestNextPrompt(rpc.inner as unknown as AgentSession, replyId, {
    current,
    signal: request.signal,
    onUsage: (leafId) => rpc.announceSuggestionUsage(replyId, leafId),
  });
  return suggestion && current() && !request.signal.aborted ? Response.json({ suggestion }) : new Response(null, { status: 204 });
}
