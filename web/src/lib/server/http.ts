import "server-only";
import { toAppError } from "./errors";

export function jsonError(e: unknown): Response {
  const err = toAppError(e);
  const headers: Record<string, string> = {};
  if (err.code === "busy") headers["retry-after"] = err.detail?.retryAfterSeconds ?? "300";
  return Response.json({ error: err.message, code: err.code, detail: err.detail }, { status: err.status, headers });
}

/** Streams one JSON object per line while `run` works. */
export function ndjson<T>(run: (emit: (e: T) => void) => Promise<void>): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const emit = (e: T) => {
        if (!open) return;
        try {
          controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
        } catch {
          open = false; // client went away; the work still finishes so money never stays half-moved
        }
      };
      try {
        await run(emit);
      } finally {
        if (open) controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "content-encoding": "none",
      "x-accel-buffering": "no",
    },
  });
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const v = await req.json();
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
