import { QueryClient } from "@tanstack/react-query";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_RETRIES = 3;

// Client errors (401/403/404, ...) will not succeed on retry; only retry server and network errors.
export const shouldRetry = (failureCount: number, error: unknown) =>
  failureCount < MAX_RETRIES &&
  !(error instanceof ApiError && error.status >= 400 && error.status < 500);

export const createQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: shouldRetry } } });
