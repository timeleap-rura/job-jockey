// Errors of execution operations that callers report back (the API maps `code` to an HTTP status).
export type ExecutionErrorCode = "invalid" | "not_found" | "conflict" | "unavailable";

export class ExecutionServiceError extends Error {
  readonly code: ExecutionErrorCode;

  constructor(code: ExecutionErrorCode, message: string) {
    super(message);
    this.name = "ExecutionServiceError";
    this.code = code;
  }
}
