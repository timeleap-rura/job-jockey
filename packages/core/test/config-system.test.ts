import { expect, test } from "vitest";
import { loadConfig } from "../src/config/load.ts";
import { RETENTION_JOB, withSystemJobs } from "../src/config/system.ts";
import { baseFiles, functionArn, jobFile } from "./support/config.ts";

const retentionFunctionArn = functionArn("job-jockey-dev-retention");

test("adds the retention job, scheduled daily, when the retention Lambda is deployed", () => {
  const loaded = loadConfig(withSystemJobs(baseFiles(), { retentionFunctionArn }), "dev");
  expect(loaded.errors).toEqual([]);
  expect(loaded.state?.jobs.find((j) => j.name === RETENTION_JOB)).toMatchObject({
    runner: "lambda",
    target: { functionArn: retentionFunctionArn },
    ownerTeam: "job-jockey",
    timeoutSec: 900,
    concurrency: { policy: "skip", max: 1 },
    notifications: [],
    schedules: [
      expect.objectContaining({
        name: "daily",
        expression: "cron(0 3 * * ? *)",
        timezone: "Asia/Tokyo",
        enabled: true,
      }),
    ],
  });
});

test("adds nothing where the retention Lambda is not deployed", () => {
  const files = baseFiles();
  expect(withSystemJobs(files, { retentionFunctionArn: null })).toEqual(files);
});

test.each([".yaml", ".yml"])(
  "a %s file of the same name in config/ replaces the default",
  (extension) => {
    const path = `jobs/${RETENTION_JOB}${extension}`;
    const own = jobFile(RETENTION_JOB, "timeoutSeconds: 600");
    const files = withSystemJobs({ ...baseFiles(), [path]: own }, { retentionFunctionArn });
    expect(files).toEqual({ ...baseFiles(), [path]: own });
  },
);

test("does not change the files it is given", () => {
  const files = baseFiles();
  withSystemJobs(files, { retentionFunctionArn });
  expect(files).toEqual(baseFiles());
});
