// A protoc plugin that writes the API reference (doc/api.md) from proto/: each RPC with the path
// and permission of its (http) and (permission) options, and every message and enum with its
// comments and protovalidate rules. Run by `buf generate` (scripts/protoc-gen-api-doc.ts).
import {
  create,
  createFileRegistry,
  type DescEnum,
  type DescExtension,
  type DescField,
  type DescFile,
  type DescMessage,
  type DescService,
  type FileRegistry,
  getOption,
  hasOption,
  type JsonValue,
  ScalarType,
  toJson,
} from "@bufbuild/protobuf";
import {
  type CodeGeneratorRequest,
  CodeGeneratorResponse_Feature,
  CodeGeneratorResponseSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { getComments, type Plugin } from "@bufbuild/protoplugin";

const PACKAGE = "jobjockey.v1";

const CONVENTIONS = `## Conventions

- Every path below is under \`/api/v1\`. \`GET /api/v1/health\` (no authentication, JSON
  \`{"status":"ok"}\`) is a liveness check and is not part of this reference.
- Authenticate with \`Authorization: Bearer <access token>\` (Cognito). Users get permissions from
  their roles (\`viewer\`: read; \`operator\`: read, execute), M2M clients from their scopes
  (\`job-jockey/read\`, \`job-jockey/execute\`).
- \`POST\` requests send the hex SHA-256 of their body in \`x-amz-content-sha256\` (CloudFront signs
  them to the API but cannot hash bodies); without it, or when it does not match, they are a 403.
  The generated clients send it.
- Bodies are binary protobuf (\`application/x-protobuf\`) or the protobuf JSON form
  (\`application/json\`). Responses are binary when \`Accept\` lists \`application/x-protobuf\`, and
  JSON otherwise.
- \`GET\` requests take their fields from the path and the query string, whose keys are the JSON
  field names (\`?nextToken=\`, \`?status=EXECUTION_STATUS_FAILED\`); an unknown key is a 400.
  \`POST\` requests take them from the body; a field in the path wins over the body.
- Errors are an [Error](#Error) with the status: 400 (invalid request, including the rules
  below), 401, 403, 404, 409 (conflict), 410 (archived), 415 (unsupported Content-Type), 503
  (could not start), 500.
- Runs and retries accept \`Idempotency-Key\` (1 to 255 characters): repeating a request with the
  same key returns the first response; a different request with the key is a 400, and 409 while
  the first is in progress.
- Clients should ignore fields they do not know; new fields are added without a new version.
`;

const oneLine = (text: string | undefined) =>
  (text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ");

const describe = (desc: Parameters<typeof getComments>[0]) => {
  const c = getComments(desc);
  return oneLine([c.leading, c.trailing].filter(Boolean).join("\n"));
};

// Escapes what would break a table cell.
const cell = (text: string) => text.replaceAll("|", "\\|");

// Names inside the package without it (Job.LambdaTarget), others in full.
const shortName = (typeName: string) =>
  typeName.startsWith(`${PACKAGE}.`) ? typeName.slice(PACKAGE.length + 1) : typeName;
const link = (typeName: string) => `[${shortName(typeName)}](#${shortName(typeName)})`;
const anchor = (typeName: string) => `<a id="${shortName(typeName)}"></a>`;

const WELL_KNOWN: Record<string, string> = {
  "google.protobuf.Timestamp": "Timestamp (RFC 3339 string in JSON)",
  "google.protobuf.Struct": "object (any JSON object)",
  "google.protobuf.Value": "any JSON value",
};

function typeOf(field: DescField): string {
  const element = (() => {
    switch (field.fieldKind) {
      case "scalar":
        return ScalarType[field.scalar].toLowerCase();
      case "enum":
        return link(field.enum.typeName);
      case "message":
        return WELL_KNOWN[field.message.typeName] ?? link(field.message.typeName);
      case "list":
        if (field.listKind === "scalar") return ScalarType[field.scalar].toLowerCase();
        if (field.listKind === "enum") return link(field.enum.typeName);
        return WELL_KNOWN[field.message.typeName] ?? link(field.message.typeName);
      case "map":
        return "map";
    }
  })();
  return field.fieldKind === "list" ? `${element}[]` : element;
}

// protovalidate rules as written, e.g. "uuid", "gte 1, lte 200", "pattern `^[a-z]$`".
function rulesOf(field: DescField, rules: DescExtension | undefined, registry: FileRegistry) {
  if (rules?.fieldKind !== "message" || !hasOption(field, rules)) return "";
  const json = toJson(rules.message, getOption(field, rules) as never, { registry }) as Record<
    string,
    JsonValue
  >;
  return Object.entries(json)
    .flatMap(([kind, value]) =>
      value === null || typeof value !== "object" || Array.isArray(value)
        ? [value === true ? kind : `${kind} ${JSON.stringify(value)}`]
        : Object.entries(value).map(([rule, v]) => ruleText(rule, v)),
    )
    .join(", ");
}

function ruleText(rule: string, value: JsonValue): string {
  if (value === true) return rule;
  if (typeof value === "string") return `${rule} \`${value}\``;
  return `${rule} ${JSON.stringify(value)}`;
}

function renderMessage(
  message: DescMessage,
  rules: DescExtension | undefined,
  registry: FileRegistry,
) {
  const lines = [`${anchor(message.typeName)}`, `### ${shortName(message.typeName)}`, ""];
  const about = describe(message);
  if (about) lines.push(about, "");
  if (message.fields.length === 0) {
    lines.push("No fields.", "");
    return lines;
  }
  lines.push("| Field | Type | Rules | Description |", "| --- | --- | --- | --- |");
  for (const field of message.fields) {
    const notes = [
      field.proto.proto3Optional ? "Optional." : "",
      field.oneof && !field.proto.proto3Optional ? `One of \`${field.oneof.name}\`.` : "",
      describe(field),
    ].filter(Boolean);
    lines.push(
      `| \`${field.jsonName}\` | ${typeOf(field)} | ${cell(rulesOf(field, rules, registry))} | ${cell(notes.join(" "))} |`,
    );
  }
  lines.push("");
  return lines;
}

function renderEnum(e: DescEnum) {
  const lines = [`${anchor(e.typeName)}`, `### ${shortName(e.typeName)}`, ""];
  const about = describe(e);
  if (about) lines.push(about, "");
  lines.push("| Value | Number | Description |", "| --- | --- | --- |");
  for (const v of e.values) {
    lines.push(`| \`${v.name}\` | ${v.number} | ${cell(describe(v))} |`);
  }
  lines.push("");
  return lines;
}

type Route = { method: string; path: string; permission: string; status: number };

function routeOf(
  rpc: DescService["methods"][number],
  http: DescExtension | undefined,
  permission: DescExtension | undefined,
  registry: FileRegistry,
): Route {
  const rule = (http && hasOption(rpc, http) ? getOption(rpc, http) : {}) as {
    method?: number;
    path?: string;
    successStatus?: number;
  };
  const label = (enumName: string, value: number | undefined) => {
    const name = registry.getEnum(`${PACKAGE}.${enumName}`)?.value[value ?? 0]?.localName;
    return name && value ? name : "?";
  };
  return {
    method: label("HttpMethod", rule.method),
    path: `/api/v1${rule.path ?? "?"}`,
    permission: label(
      "Permission",
      permission && hasOption(rpc, permission) ? (getOption(rpc, permission) as number) : 0,
    ).toLowerCase(),
    status: rule.successStatus || 200,
  };
}

// The reference of the package's files, from a registry with source info (for the comments).
export function renderApiDoc(registry: FileRegistry, files: readonly string[]): string {
  const http = registry.getExtension(`${PACKAGE}.http`);
  const permission = registry.getExtension(`${PACKAGE}.permission`);
  const rules = registry.getExtension("buf.validate.field");
  const descs = files
    .map((name) => registry.getFile(name))
    .filter((f): f is DescFile => f !== undefined && f.proto.package === PACKAGE);
  const services = descs.flatMap((f) => f.services);
  const messages: DescMessage[] = [];
  const enums: DescEnum[] = [];
  const collect = (m: DescMessage) => {
    messages.push(m);
    enums.push(...m.nestedEnums);
    m.nestedMessages.forEach(collect);
  };
  for (const f of descs) {
    f.messages.forEach(collect);
    enums.push(...f.enums);
  }
  const byName = (a: { typeName: string }, b: { typeName: string }) =>
    shortName(a.typeName).localeCompare(shortName(b.typeName));

  const out = [
    "# Job Jockey API v1",
    "",
    "<!-- Generated from packages/proto/proto by `pnpm proto:generate`. Do not edit. -->",
    "",
    CONVENTIONS,
    "## Endpoints",
    "",
    "| Method | Path | Permission | RPC |",
    "| --- | --- | --- | --- |",
  ];
  const sections: string[] = [];
  for (const service of services) {
    sections.push(`### ${service.name}`, "");
    const about = describe(service);
    if (about) sections.push(about, "");
    for (const rpc of service.methods) {
      const r = routeOf(rpc, http, permission, registry);
      const id = `${service.name}.${rpc.name}`;
      out.push(`| ${r.method} | \`${r.path}\` | ${r.permission} | [${id}](#${id}) |`);
      sections.push(
        `<a id="${id}"></a>`,
        `#### ${rpc.name}`,
        "",
        `\`${r.method} ${r.path}\` · permission \`${r.permission}\` · ${r.status} on success`,
        "",
      );
      const rpcAbout = describe(rpc);
      if (rpcAbout) sections.push(rpcAbout, "");
      sections.push(
        `Request: ${link(rpc.input.typeName)} · Response: ${link(rpc.output.typeName)}`,
        "",
      );
    }
  }
  out.push("", "## Services", "", ...sections, "## Messages", "");
  for (const m of messages.sort(byName)) out.push(...renderMessage(m, rules, registry));
  out.push("## Enums", "");
  for (const e of enums.sort(byName)) out.push(...renderEnum(e));
  return `${out.join("\n").trimEnd()}\n`;
}

export const apiDocPlugin: Plugin = {
  name: "protoc-gen-api-doc",
  version: "v1",
  run(request: CodeGeneratorRequest) {
    const registry = createFileRegistry(
      create(FileDescriptorSetSchema, { file: request.protoFile }),
    );
    return create(CodeGeneratorResponseSchema, {
      supportedFeatures: BigInt(CodeGeneratorResponse_Feature.PROTO3_OPTIONAL),
      file: [{ name: "api.md", content: renderApiDoc(registry, request.fileToGenerate) }],
    });
  },
};
