import { DEV_ONLY_pendingRpcFlakes, DEV_ONLY_queueRpcFlakes, RPC_FLAKES, devFailureInjectionEnabled, type RpcFlake } from "@/lib/server/devFailureInjection";
import { readJson } from "@/lib/server/http";

// DEV ONLY: queue RPC flakes for the relayer's next sends. 404 when NODE_ENV is production.
export async function POST(req: Request) {
  if (!devFailureInjectionEnabled()) return new Response("Not found", { status: 404 });
  const body = await readJson(req);
  const modes = body.modes as RpcFlake[];
  if (!Array.isArray(modes) || modes.length > 10 || !modes.every((m) => RPC_FLAKES.includes(m))) {
    return Response.json({ error: `modes must be a list of ${RPC_FLAKES.join(", ")} (at most 10)` }, { status: 400 });
  }
  DEV_ONLY_queueRpcFlakes(modes);
  return Response.json({ queued: modes, devOnly: true });
}

export async function GET() {
  if (!devFailureInjectionEnabled()) return new Response("Not found", { status: 404 });
  return Response.json({ pending: DEV_ONLY_pendingRpcFlakes() });
}

export async function DELETE() {
  if (!devFailureInjectionEnabled()) return new Response("Not found", { status: 404 });
  DEV_ONLY_queueRpcFlakes([]);
  return Response.json({ cleared: true });
}
