import { QueryCache, QueryClient } from "@tanstack/react-query";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_RETRIES = 3;

// Client errors (401/403/404, ...) will not succeed on retry; only retry server and network errors.
export const shouldRetry = (failureCount: number, error: unknown) =>
  failureCount < MAX_RETRIES &&
  !(error instanceof ApiError && error.status >= 400 && error.status < 500);

// onUnauthorized runs when the API rejects the session (expired or revoked token), so the user can
// be sent through sign-in again instead of being left on an error.
export const createQueryClient = ({ onUnauthorized }: { onUnauthorized: () => void }) =>
  new QueryClient({
    defaultOptions: { queries: { retry: shouldRetry } },
    queryCache: new QueryCache({
      onError: (error) => {
        if (error instanceof ApiError && error.status === 401) onUnauthorized();
      },
    }),
  });
