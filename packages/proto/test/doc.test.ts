import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, createFileRegistry, fromBinary } from "@bufbuild/protobuf";
import {
  CodeGeneratorRequestSchema,
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { describe, expect, it } from "vitest";
import { apiDocPlugin, renderApiDoc } from "../src/doc.ts";
import { file_jobjockey_v1_http } from "../src/gen/jobjockey/v1/http_pb.js";

const root = join(import.meta.dirname, "..");

// proto/ as buf builds it, with source info (the comments); an image reads as a descriptor set.
const image = () => {
  const out = join(mkdtempSync(join(tmpdir(), "api-doc-")), "image.binpb");
  execFileSync(join(root, "node_modules/.bin/buf"), ["build", "-o", out], { cwd: root });
  return fromBinary(FileDescriptorSetSchema, readFileSync(out));
};
const ours = (set: ReturnType<typeof image>) =>
  set.file.map((f) => f.name).filter((n) => n.startsWith("jobjockey/"));

describe("the API reference", () => {
  const set = image();

  it("is what doc/api.md holds (run `pnpm proto:generate` after changing proto/)", () => {
    const rendered = renderApiDoc(createFileRegistry(set), ours(set));
    expect(rendered).toBe(readFileSync(join(root, "doc/api.md"), "utf8"));
  });

  it("lists each RPC with its path, permission and status, and the rules of each field", () => {
    const doc = renderApiDoc(createFileRegistry(set), ours(set));
    expect(doc).toContain(
      "| POST | `/api/v1/jobs/{name}/runs` | execute | [ExecutionService.RunJob](#ExecutionService.RunJob) |",
    );
    expect(doc).toContain("`POST /api/v1/pipeline-runs/{id}/retry` · permission `execute` · 202");
    expect(doc).toContain("| `limit` | int32 | lte 200, gte 1 | Optional. 50 when unset. |");
    expect(doc).toContain("| `cursor` | string | uuid | Optional.");
    expect(doc).toContain(
      "| `lambda` | [Job.LambdaTarget](#Job.LambdaTarget) |  | One of `target`. |",
    );
    expect(doc).toContain("| `EXECUTION_STATUS_TIMED_OUT` | 5 |  |");
  });

  it("is written by the plugin as api.md", () => {
    const res = apiDocPlugin.run(
      create(CodeGeneratorRequestSchema, { protoFile: set.file, fileToGenerate: ours(set) }),
    );
    expect(res.file.map((f) => f.name)).toEqual(["api.md"]);
    expect(res.file[0]?.content).toBe(readFileSync(join(root, "doc/api.md"), "utf8"));
  });

  it("marks what it cannot read instead of failing", () => {
    // An RPC without options, and the field types the API does not use (yet).
    const file = create(FileDescriptorProtoSchema, {
      name: "jobjockey/v1/extra.proto",
      package: "jobjockey.v1",
      syntax: "proto3",
      dependency: ["jobjockey/v1/http.proto"],
      messageType: [
        {
          name: "Extra",
          field: [
            { name: "tags", number: 1, type: 9, label: 3, jsonName: "tags" },
            {
              name: "methods",
              number: 2,
              type: 14,
              label: 3,
              typeName: ".jobjockey.v1.HttpMethod",
              jsonName: "methods",
            },
            {
              name: "rules",
              number: 3,
              type: 11,
              label: 3,
              typeName: ".jobjockey.v1.HttpRule",
              jsonName: "rules",
            },
            {
              name: "labels",
              number: 4,
              type: 11,
              label: 3,
              typeName: ".jobjockey.v1.Extra.LabelsEntry",
              jsonName: "labels",
            },
          ],
          nestedType: [
            {
              name: "LabelsEntry",
              field: [
                { name: "key", number: 1, type: 9, label: 1, jsonName: "key" },
                { name: "value", number: 2, type: 9, label: 1, jsonName: "value" },
              ],
              options: { mapEntry: true },
            },
          ],
        },
        { name: "Empty" },
      ],
      service: [
        {
          name: "ExtraService",
          method: [
            { name: "Bare", inputType: ".jobjockey.v1.Empty", outputType: ".jobjockey.v1.Extra" },
          ],
        },
      ],
    });
    const registry = createFileRegistry(file, (name) =>
      name === "jobjockey/v1/http.proto" ? file_jobjockey_v1_http : undefined,
    );
    const doc = renderApiDoc(registry, ["jobjockey/v1/extra.proto", "google/protobuf/other.proto"]);
    expect(doc).toContain("| ? | `/api/v1?` | ? | [ExtraService.Bare](#ExtraService.Bare) |");
    expect(doc).toContain("| `tags` | string[] |");
    expect(doc).toContain("| `methods` | [HttpMethod](#HttpMethod)[] |");
    expect(doc).toContain("| `rules` | [HttpRule](#HttpRule)[] |");
    expect(doc).toContain("| `labels` | map |");
    expect(doc).toContain("### Empty\n\nNo fields.");
  });
});
