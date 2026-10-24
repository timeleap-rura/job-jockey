// config-apply / config-plan Lambda (docs/design.md §4). CI invokes it over IAM with the files under
// config/, read by `jobctl`. The same bundle is deployed twice: config-plan has CONFIG_APPLY_MODE=plan
// and a role without write access to EventBridge Scheduler, so PR workflows can only plan.
import { configServiceFromEnv } from "@job-scheduler/core/aws";
import {
  applyConfig,
  type ConfigResult,
  type ConfigServiceDeps,
  planConfig,
} from "@job-scheduler/core/config";
import { z } from "zod";

const eventSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("plan"), files: z.record(z.string(), z.string()) }),
  z.object({
    mode: z.literal("apply"),
    files: z.record(z.string(), z.string()),
    gitSha: z.string().min(1),
    // Who triggered the apply, e.g. "github:octocat". Recorded as given: only CI can invoke this.
    actor: z.string().min(1),
  }),
]);

export type ConfigApplyEvent = z.input<typeof eventSchema>;

export function createHandler(getDeps: () => ConfigServiceDeps, onlyPlan: boolean) {
  return async (event: unknown): Promise<ConfigResult> => {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) throw new Error(`invalid event: ${z.prettifyError(parsed.error)}`);
    const request = parsed.data;
    if (request.mode === "plan") return planConfig(getDeps(), request.files);
    if (onlyPlan) throw new Error("this function only plans");
    return applyConfig(getDeps(), request.files, { gitSha: request.gitSha, actor: request.actor });
  };
}

let deps: ConfigServiceDeps | undefined;
export const handler = createHandler(
  () => (deps ??= configServiceFromEnv()),
  process.env.CONFIG_APPLY_MODE === "plan",
);
