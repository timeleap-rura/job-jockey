// Serves the RPCs of packages/proto over plain HTTP: each RPC at the path of its (http) option,
// behind authentication and its (permission), with requests decoded from the path, query string or
// body, checked against their protovalidate rules, and responses encoded by the Accept header.
import {
  create,
  type DescMessage,
  type MessageInitShape,
  type MessageShape,
} from "@bufbuild/protobuf";
import type { GenService, GenServiceMethods } from "@bufbuild/protobuf/codegenv2";
import { pathToString } from "@bufbuild/protobuf/reflect";
import { createValidator } from "@bufbuild/protovalidate";
import {
  decodeBody,
  ErrorSchema,
  encodeBody,
  HttpCodecError,
  type Route,
  requestFromParams,
  routeOf,
  wantsProtobuf,
} from "@job-jockey/proto";
import { trace } from "@opentelemetry/api";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type AccessTokenVerifier,
  type AuthEnv,
  authenticate,
  type Principal,
  requirePermission,
} from "./auth.ts";

export interface RpcContext {
  principal: Principal;
  headers: Headers;
}

type Awaitable<T> = T | Promise<T>;

export type ServiceImpl<S extends GenServiceMethods> = {
  [K in keyof S]: (
    request: MessageShape<S[K]["input"]>,
    ctx: RpcContext,
  ) => Awaitable<MessageInitShape<S[K]["output"]>>;
};

// The implementation of a generated service, e.g. Impl<typeof JobService>.
export type Impl<T> = T extends GenService<infer S> ? ServiceImpl<S> : never;

// Errors other than HTTPException that handlers may throw, as a status and a message; undefined
// for unexpected errors, which become 500.
export type ErrorMapper = (
  err: unknown,
) => { status: ContentfulStatusCode; message: string } | undefined;

const validator = createValidator();

const respond = <Desc extends DescMessage>(
  c: Context,
  schema: Desc,
  message: MessageShape<Desc>,
  status: ContentfulStatusCode,
) => {
  const { body, contentType } = encodeBody(schema, message, wantsProtobuf(c.req.header("accept")));
  return c.body(body, status, { "content-type": contentType });
};

export const errorResponse = (c: Context, status: ContentfulStatusCode, message: string) =>
  respond(c, ErrorSchema, create(ErrorSchema, { message }), status);

export function rpcErrorHandler(mapError: ErrorMapper) {
  return (err: Error, c: Context) => {
    if (err instanceof HTTPException) return errorResponse(c, err.status, err.message);
    if (err instanceof HttpCodecError) return errorResponse(c, err.status, err.message);
    const mapped = mapError(err);
    if (mapped) return errorResponse(c, mapped.status, mapped.message);
    console.error(err);
    return errorResponse(c, 500, "internal server error");
  };
}

async function decodeRequest<Desc extends DescMessage>(
  c: Context,
  schema: Desc,
  route: Route,
): Promise<MessageShape<Desc>> {
  const params = Object.fromEntries(route.pathParams.map((p) => [p, c.req.param(p) ?? ""]));
  if (route.method === "GET") {
    return requestFromParams(schema, params, new URL(c.req.url).searchParams);
  }
  const body = new Uint8Array(await c.req.arrayBuffer());
  const message: Record<string, unknown> = decodeBody(schema, c.req.header("content-type"), body);
  // The path wins over the same field in the body.
  const fromPath: Record<string, unknown> = requestFromParams(
    schema,
    params,
    new URLSearchParams(),
  );
  for (const field of schema.fields) {
    if (field.name in params) message[field.localName] = fromPath[field.localName];
  }
  return message as MessageShape<Desc>;
}

function validate<Desc extends DescMessage>(schema: Desc, message: MessageShape<Desc>) {
  const result = validator.validate(schema, message);
  if (result.kind === "valid") return;
  if (result.kind === "error") throw result.error;
  const details = result.error.violations.map((v) => `${pathToString(v.field)}: ${v.message}`);
  throw new HttpCodecError(400, details.join("; "));
}

// Registers every RPC of the service on the app.
export function mountService<S extends GenServiceMethods>(
  app: Hono<AuthEnv>,
  verifier: AccessTokenVerifier,
  service: GenService<S>,
  impl: ServiceImpl<S>,
) {
  for (const rpc of service.methods) {
    const route = routeOf(rpc);
    // Hono writes path parameters as ":name".
    const path = route.path.replace(/\{(\w+)\}/g, ":$1");
    const handler = impl[rpc.localName as keyof S] as unknown as (
      request: MessageShape<DescMessage>,
      ctx: RpcContext,
    ) => Awaitable<MessageInitShape<DescMessage>>;
    app.on(
      route.method,
      path,
      authenticate(verifier),
      requirePermission(route.permission),
      async (c) => {
        trace
          .getActiveSpan()
          ?.updateName(`${route.method} ${route.path}`)
          .setAttribute("rpc.method", `${service.typeName}/${rpc.name}`);
        const request = await decodeRequest(c, rpc.input, route);
        validate(rpc.input, request);
        const output = await handler(request, {
          principal: c.var.principal,
          headers: c.req.raw.headers,
        });
        return respond(
          c,
          rpc.output,
          create(rpc.output, output),
          route.successStatus as ContentfulStatusCode,
        );
      },
    );
  }
  return app;
}
