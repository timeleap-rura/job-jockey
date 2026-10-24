// The routes of the RPCs, read from their (http) and (permission) options.
import { type DescEnum, type DescMethod, type DescService, getOption } from "@bufbuild/protobuf";
import { AuditService } from "./gen/jobjockey/v1/audit_pb.js";
import { ExecutionService } from "./gen/jobjockey/v1/executions_pb.js";
import {
  HttpMethod,
  http,
  Permission,
  permission as permissionOption,
} from "./gen/jobjockey/v1/http_pb.js";
import { JobService } from "./gen/jobjockey/v1/jobs_pb.js";
import { MeService } from "./gen/jobjockey/v1/me_pb.js";
import { PipelineService } from "./gen/jobjockey/v1/pipelines_pb.js";

export const SERVICES: readonly DescService[] = [
  MeService,
  JobService,
  ExecutionService,
  PipelineService,
  AuditService,
];

// An enum value without its prefix, as screens show it: EXECUTION_STATUS_TIMED_OUT -> "TIMED_OUT".
// The JSON form of a message carries the full name instead.
export const enumLabel = (schema: DescEnum, value: number): string =>
  schema.value[value]?.localName ?? String(value);

// The other way around, for values stored as lower-case or camelCase words: "timed_out",
// "TIMED_OUT" and "timedOut" are EXECUTION_STATUS_TIMED_OUT. Throws on a value the enum lacks.
export function enumValue(schema: DescEnum, label: string): number {
  const name = label.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
  const value = schema.values.find((v) => v.localName === name);
  if (!value || value.number === 0) throw new Error(`${schema.typeName} has no value "${label}"`);
  return value.number;
}

export interface Route {
  method: "GET" | "POST";
  // Relative to /api/v1, with `{field}` placeholders.
  path: string;
  // The request fields bound from the path.
  pathParams: readonly string[];
  successStatus: number;
  permission: "read" | "execute";
  rpc: DescMethod;
}

const METHODS = { [HttpMethod.GET]: "GET", [HttpMethod.POST]: "POST" } as const;
const PERMISSIONS = { [Permission.READ]: "read", [Permission.EXECUTE]: "execute" } as const;

// The route of an RPC, from its (http) and (permission) options. Throws when either is missing or a
// path placeholder is not a field of the request, so a mistake fails at startup and in tests.
export function routeOf(rpc: DescMethod): Route {
  const rule = getOption(rpc, http);
  const method = METHODS[rule.method as keyof typeof METHODS];
  const permission = PERMISSIONS[getOption(rpc, permissionOption) as keyof typeof PERMISSIONS];
  if (!method || !rule.path.startsWith("/")) {
    throw new Error(`${rpc.parent.typeName}.${rpc.name} has no (http) option`);
  }
  if (!permission) throw new Error(`${rpc.parent.typeName}.${rpc.name} has no (permission) option`);
  const pathParams = [...rule.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string);
  for (const param of pathParams) {
    if (!rpc.input.fields.some((f) => f.name === param)) {
      throw new Error(`${rpc.input.typeName} has no field "${param}" for ${rule.path}`);
    }
  }
  return {
    method,
    path: rule.path,
    pathParams,
    successStatus: rule.successStatus || 200,
    permission,
    rpc,
  };
}

export const routes = (services: readonly DescService[] = SERVICES): Route[] =>
  services.flatMap((s) => s.methods.map(routeOf));
