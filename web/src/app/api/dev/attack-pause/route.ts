import { devFailureInjectionEnabled } from "@/lib/server/devFailureInjection";
import { DEV_ONLY_armAttackPause, DEV_ONLY_releaseAttackPause } from "@/lib/server/devAttackPause";

// DEV ONLY: hold the next steal-key run after it opens its target request (POST), let it go (DELETE).
export async function POST() {
  if (!devFailureInjectionEnabled()) return new Response("Not found", { status: 404 });
  DEV_ONLY_armAttackPause();
  return Response.json({ armed: true, devOnly: true });
}

export async function DELETE() {
  if (!devFailureInjectionEnabled()) return new Response("Not found", { status: 404 });
  DEV_ONLY_releaseAttackPause();
  return Response.json({ released: true });
}
