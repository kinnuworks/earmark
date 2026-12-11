import "server-only";
import type { ErrorCode } from "../types";

export class AppError extends Error {
  code: ErrorCode;
  status: number;
  detail?: Record<string, string>;
  constructor(code: ErrorCode, message: string, status = 500, detail?: Record<string, string>) {
    super(message);
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

export function toAppError(e: unknown): AppError {
  if (e instanceof AppError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  // viem errors carry long multi-line messages; keep the first useful line
  const short = (e as { shortMessage?: string })?.shortMessage ?? msg.split("\n")[0];
  return new AppError("chain", short.slice(0, 400));
}
