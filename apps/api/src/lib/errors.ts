import type { ErrorCode, ErrorEnvelope } from "@micrelay/contracts";

export class AppError extends Error {
  readonly httpStatus: number;
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    httpStatus: number,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "AppError";
    this.httpStatus = httpStatus;
    this.code = code;
    if (details) {
      this.details = details;
    }
  }

  toEnvelope(): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}
