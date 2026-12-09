// The API checks job, pipeline and schedule names, timeouts and activation minutes with
// protovalidate, config/ with zod; the two must accept the same values, or a run could be refused
// for a job that config apply accepted.
import { create, type DescField, type DescMessage } from "@bufbuild/protobuf";
import { createValidator } from "@bufbuild/protovalidate";
import { activationMinutesSchema, nameSchema, timeoutSchema } from "@job-jockey/core/config";
import { SERVICES } from "@job-jockey/proto";
import { describe, expect, it } from "vitest";

const validator = createValidator();

// The request fields with the given proto name, across every RPC.
const requestFields = (name: string) =>
  SERVICES.flatMap((s) => s.methods.map((m) => m.input))
    .flatMap((message) => message.fields.map((field) => ({ message, field })))
    .filter(({ field }) => field.name === name);

// Whether protovalidate accepts the value in this field (other fields' violations aside).
const accepts = (message: DescMessage, field: DescField, value: unknown) => {
  const result = validator.validate(message, create(message, { [field.localName]: value }));
  if (result.kind === "error") throw result.error;
  return (
    result.kind === "valid" ||
    !result.error.violations.some(
      (v) => v.field[0]?.kind === "field" && v.field[0].name === field.name,
    )
  );
};

const agree = (
  name: string,
  schema: { safeParse: (v: unknown) => { success: boolean } },
  values: unknown[],
) => {
  const fields = requestFields(name);
  for (const { message, field } of fields) {
    for (const value of values) {
      expect({
        field: `${message.typeName}.${field.name}`,
        value,
        accepted: accepts(message, field, value),
      }).toEqual({
        field: `${message.typeName}.${field.name}`,
        value,
        accepted: schema.safeParse(value).success,
      });
    }
  }
  return fields.map(({ message }) => message.name);
};

describe("protovalidate and the config schema", () => {
  it("accept the same job and pipeline names", () => {
    const names = ["a", "0", "nightly-report", "a1-b2", "a".repeat(63)];
    const bad = ["", "A", "-a", "a-", "a_b", "a.b", "a b", "a".repeat(64), "ünï"];
    expect(agree("name", nameSchema, [...names, ...bad])).toEqual([
      "GetJobRequest",
      "ActivateJobScheduleRequest",
      "StopJobScheduleActivationRequest",
      "RunJobRequest",
      "GetPipelineRequest",
      "RunPipelineRequest",
      "ActivatePipelineScheduleRequest",
      "StopPipelineScheduleActivationRequest",
    ]);
    expect(agree("schedule", nameSchema, [...names, ...bad])).toEqual([
      "ActivateJobScheduleRequest",
      "StopJobScheduleActivationRequest",
      "ActivatePipelineScheduleRequest",
      "StopPipelineScheduleActivationRequest",
    ]);
  });

  it("accept the same activation minutes", () => {
    expect(agree("minutes", activationMinutesSchema, [-1, 0, 1, 30, 1440, 1441])).toEqual([
      "ActivateJobScheduleRequest",
      "ActivatePipelineScheduleRequest",
    ]);
  });

  it("accept the same timeouts", () => {
    const year = 365 * 24 * 60 * 60;
    expect(agree("timeout_seconds", timeoutSchema, [-1, 0, 1, 3600, year, year + 1])).toEqual([
      "RunJobRequest",
      "RunPipelineRequest",
    ]);
  });
});
