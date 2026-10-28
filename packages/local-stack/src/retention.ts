// `pnpm dev:retention`: what the daily retention Lambda does, in-process against the local
// environment (docker compose PostgreSQL + the MiniStack bucket job-jockey-local-archive). The
// retention periods come from EXECUTION_RETENTION_DAYS / IDEMPOTENCY_KEY_RETENTION_DAYS.
import { retentionDepsFromEnv, retentionSettingsFromEnv } from "@job-jockey/core/aws";
import { applyRetention } from "@job-jockey/core/retention";
import { localAwsEnv } from "./aws-env.ts";

const env = { ...process.env, ...localAwsEnv() };
const settings = retentionSettingsFromEnv(env);
const result = await applyRetention(retentionDepsFromEnv(env), { now: new Date(), ...settings });
console.log(JSON.stringify({ ...settings, ...result }, null, 2));
process.exit(0);
