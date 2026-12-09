// Schemas of the files under config/ (docs/design.md §4). Objects are strict so that typos in keys
// fail validation instead of being silently ignored.
import { z } from "zod";

export const API_VERSION = "job-jockey/v1";

// Also used in EventBridge Scheduler names, so keep to lowercase letters, digits and hyphens.
export const nameSchema = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, "must be lowercase letters, digits and hyphens");

const jsonObject = z.record(z.string(), z.unknown());

const timezoneSchema = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, "must be an IANA time zone");

const CRON_FIELD_COUNT = 6;

// EventBridge Scheduler cron: minutes hours day-of-month month day-of-week year, where exactly one of
// day-of-month and day-of-week is "?".
export const cronSchema = z.string().superRefine((cron, ctx) => {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== CRON_FIELD_COUNT) {
    ctx.addIssue({
      code: "custom",
      message: `must have ${CRON_FIELD_COUNT} fields (minutes hours day-of-month month day-of-week year)`,
    });
    return;
  }
  if ((fields[2] === "?") === (fields[4] === "?")) {
    ctx.addIssue({
      code: "custom",
      message: 'exactly one of day-of-month and day-of-week must be "?"',
    });
  }
});

export const rateSchema = z
  .string()
  .regex(
    /^(1 (minute|hour|day)|([2-9]|[1-9]\d+) (minutes|hours|days))$/,
    'must be like "1 hour" or "5 minutes"',
  );

const isoDateTime = z.iso.datetime({ offset: true });

// A day: activation is for trying a schedule out (a demo, QA), not a way to run it for good, which
// is `enabled: true` in a PR.
// The API's protovalidate rules repeat this bound (apps/api/test/rules.test.ts checks them).
export const MAX_ACTIVATION_MINUTES = 24 * 60;
export const activationMinutesSchema = z.int().min(1).max(MAX_ACTIVATION_MINUTES);

// Lets operators turn a disabled schedule on from the console or the API for up to maxMinutes, after
// which it stops on its own (docs/design.md §4 "Operations from the console / API").
const activationSchema = z.strictObject({ maxMinutes: activationMinutesSchema });

export const scheduleSchema = z
  .strictObject({
    name: nameSchema,
    // Also the EventBridge Scheduler schedule's description, which allows up to 512 characters.
    description: z.string().max(512).optional(),
    cron: cronSchema.optional(),
    rate: rateSchema.optional(),
    timezone: timezoneSchema.default("UTC"),
    enabled: z.boolean().default(true),
    input: jsonObject.default({}),
    startAt: isoDateTime.optional(),
    endAt: isoDateTime.optional(),
    activation: activationSchema.optional(),
  })
  .refine((s) => (s.cron === undefined) !== (s.rate === undefined), {
    message: "exactly one of cron and rate is required",
  });

export const NOTIFICATION_EVENTS = [
  "failure",
  "success",
  "timeout",
  "skipped",
  "long_running",
] as const;

// long_running fires once per run, when it has run for longRunningAfterSeconds.
const notificationSchema = z
  .strictObject({
    on: z.array(z.enum(NOTIFICATION_EVENTS)).min(1),
    destination: nameSchema,
    longRunningAfterSeconds: z.int().min(60).optional(),
  })
  .refine((n) => n.on.includes("long_running") === (n.longRunningAfterSeconds !== undefined), {
    message: "longRunningAfterSeconds is required with long_running, and only applies to it",
    path: ["longRunningAfterSeconds"],
  });

export const DEFAULT_MAX_WAIT_SECONDS = 3600;

// docs/design.md §2.4. maxWaitSeconds: how long a queued run waits for a slot before it is skipped.
const concurrencySchema = z
  .strictObject({
    policy: z.enum(["allow", "skip", "queue"]).default("allow"),
    max: z.int().min(1).default(1),
    maxWaitSeconds: z
      .int()
      .min(60)
      .max(7 * 24 * 60 * 60)
      .optional(),
  })
  .refine((c) => c.policy === "queue" || c.maxWaitSeconds === undefined, {
    message: "maxWaitSeconds only applies to policy: queue",
    path: ["maxWaitSeconds"],
  })
  .transform((c) =>
    c.policy === "queue"
      ? { ...c, maxWaitSeconds: c.maxWaitSeconds ?? DEFAULT_MAX_WAIT_SECONDS }
      : { policy: c.policy, max: c.max },
  )
  .default({ policy: "allow", max: 1 });

// Standard workflows run for up to a year. The API's protovalidate rules repeat these bounds and
// the name pattern (apps/api/test/rules.test.ts checks that they agree).
export const MAX_TIMEOUT_SECONDS = 365 * 24 * 60 * 60;
export const timeoutSchema = z.int().min(1).max(MAX_TIMEOUT_SECONDS);

const metadataSchema = z.strictObject({
  name: nameSchema,
  ownerTeam: z.string().min(1),
  description: z.string().optional(),
});

const lambdaFunctionArn = z
  .string()
  .regex(/^arn:aws:lambda:[a-z0-9-]+:\d{12}:function:[\w-]+(:[\w-]+)?$/, "must be a Lambda ARN");
const taskDefinitionArn = z
  .string()
  .regex(
    /^arn:aws:ecs:[a-z0-9-]+:\d{12}:task-definition\/[\w-]+(:\d+)?$/,
    "must be an ECS task definition ARN",
  );
const clusterArn = z
  .string()
  .regex(/^arn:aws:ecs:[a-z0-9-]+:\d{12}:cluster\/[\w-]+$/, "must be an ECS cluster ARN");

export const lambdaTargetSchema = z.strictObject({ functionArn: lambdaFunctionArn });
export const ecsTargetSchema = z.strictObject({
  clusterArn,
  taskDefinitionArn,
  containerName: z.string().min(1),
  subnets: z.array(z.string().regex(/^subnet-[0-9a-f]+$/)).min(1),
  securityGroups: z.array(z.string().regex(/^sg-[0-9a-f]+$/)).min(1),
  assignPublicIp: z.boolean().default(false),
});

const overridableSchema = z.enum(["input", "timeoutSeconds"]);
const manualRunSchema = z
  .strictObject({ overridable: z.array(overridableSchema).default([]) })
  .default({ overridable: [] });

const jobSpecCommon = {
  input: jsonObject.default({}),
  timeoutSeconds: timeoutSchema.default(3600),
  retry: z
    .strictObject({
      maxAttempts: z.int().min(0).max(10).default(0),
      intervalSeconds: z.int().min(1).default(30),
      backoffRate: z.number().min(1).max(10).default(2),
    })
    .default({ maxAttempts: 0, intervalSeconds: 30, backoffRate: 2 }),
  concurrency: concurrencySchema,
  schedules: z.array(scheduleSchema).default([]),
  notifications: z.array(notificationSchema).default([]),
  logs: z.strictObject({ logGroup: z.string().min(1) }).optional(),
  manualRun: manualRunSchema,
};

export const jobSpecSchema = z.discriminatedUnion("runner", [
  z.strictObject({ runner: z.literal("lambda"), target: lambdaTargetSchema, ...jobSpecCommon }),
  z.strictObject({ runner: z.literal("ecs"), target: ecsTargetSchema, ...jobSpecCommon }),
]);

export const TRIGGER_RULES = ["all_success", "all_done", "one_failed"] as const;

const nodeSchema = z.strictObject({
  id: nameSchema,
  job: nameSchema,
  dependsOn: z.array(nameSchema).default([]),
  triggerRule: z.enum(TRIGGER_RULES).default("all_success"),
  input: jsonObject.default({}),
});

export const pipelineSpecSchema = z.strictObject({
  nodes: z.array(nodeSchema).min(1),
  timeoutSeconds: timeoutSchema.default(86400),
  concurrency: concurrencySchema,
  schedules: z.array(scheduleSchema).default([]),
  notifications: z.array(notificationSchema).default([]),
  manualRun: manualRunSchema,
});

// Webhook URLs live in Secrets Manager; only the secret name is in the repository.
export const SECRET_PREFIX = "job-jockey/";
export const destinationSpecSchema = z.strictObject({
  slack: z.strictObject({
    webhookSecret: z
      .string()
      .startsWith(SECRET_PREFIX, `must start with "${SECRET_PREFIX}"`)
      .regex(/^[\w/+=.@-]+$/),
    channelLabel: z.string().optional(),
  }),
});

const overrideSchema = z.strictObject({
  enabled: z.boolean().optional(),
  schedules: z.record(nameSchema, z.strictObject({ enabled: z.boolean() })).optional(),
});

export const environmentSpecSchema = z
  .strictObject({
    variables: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string()).default({}),
    jobs: z.record(nameSchema, overrideSchema).default({}),
    pipelines: z.record(nameSchema, overrideSchema).default({}),
  })
  .default({ variables: {}, jobs: {}, pipelines: {} });

const document = <K extends string, M extends z.ZodType, S extends z.ZodType>(
  kind: K,
  metadata: M,
  spec: S,
) => z.strictObject({ apiVersion: z.literal(API_VERSION), kind: z.literal(kind), metadata, spec });

export const jobDocumentSchema = document("Job", metadataSchema, jobSpecSchema);
export const pipelineDocumentSchema = document("Pipeline", metadataSchema, pipelineSpecSchema);
export const destinationDocumentSchema = document(
  "NotificationDestination",
  z.strictObject({ name: nameSchema }),
  destinationSpecSchema,
);
export const environmentDocumentSchema = document(
  "Environment",
  z.strictObject({ name: nameSchema }),
  environmentSpecSchema,
);

export type JobDocument = z.infer<typeof jobDocumentSchema>;
export type PipelineDocument = z.infer<typeof pipelineDocumentSchema>;
export type DestinationDocument = z.infer<typeof destinationDocumentSchema>;
export type EnvironmentDocument = z.infer<typeof environmentDocumentSchema>;
export type ScheduleConfig = z.infer<typeof scheduleSchema>;
export type LambdaTarget = z.infer<typeof lambdaTargetSchema>;
export type EcsTarget = z.infer<typeof ecsTargetSchema>;
