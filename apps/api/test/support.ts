// Talks to the app in tests with the generated clients, as the console and M2M clients do.
import {
  ApiError,
  AuditService,
  createClient,
  ExecutionService,
  JobService,
  MeService,
  PipelineService,
} from "@job-jockey/proto";
import { expect } from "vitest";
import type { createApp } from "../src/app.ts";

export const clientsFor = (app: ReturnType<typeof createApp>, token?: string) => {
  const transport = {
    baseUrl: "http://api.test/api/v1",
    headers: (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {}),
    fetch: async (url: string | URL | Request, init?: RequestInit) => app.request(url, init),
  };
  return {
    me: createClient(MeService, transport),
    jobs: createClient(JobService, transport),
    executions: createClient(ExecutionService, transport),
    pipelines: createClient(PipelineService, transport),
    audit: createClient(AuditService, transport),
  };
};

// The ApiError a call fails with, checking its status.
export async function failure(call: Promise<unknown>, status: number): Promise<ApiError> {
  const err = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(status);
  return err as ApiError;
}

// A UUIDv7 created at `at` (what the database's uuidv7() would give then).
export const uuidV7 = (at: Date) =>
  `${at
    .getTime()
    .toString(16)
    .padStart(12, "0")
    .replace(/^(.{8})/, "$1-")}-7000-8000-000000000000`;
