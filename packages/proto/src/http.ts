// How request and response messages travel over HTTP, shared by the server's router and the client.
// GET requests carry their fields in the path and the query string, POST requests in the body;
// bodies are binary protobuf or the JSON form of the message, by Content-Type and Accept.
import {
  type DescMessage,
  fromBinary,
  fromJson,
  type JsonObject,
  type JsonValue,
  type MessageShape,
  ScalarType,
  toBinary,
  toJson,
} from "@bufbuild/protobuf";
import type { Route } from "./routes.ts";

export const PROTOBUF = "application/x-protobuf";
export const JSON_TYPE = "application/json";

export class HttpCodecError extends Error {
  readonly status: 400 | 415;

  constructor(status: 400 | 415, message: string) {
    super(message);
    this.status = status;
  }
}

const mediaType = (header: string | null | undefined) =>
  header?.split(";")[0]?.trim().toLowerCase() ?? "";

// Binary only when asked for; JSON otherwise, so that curl and browsers get something readable.
export const wantsProtobuf = (accept: string | null | undefined) =>
  (accept ?? "").split(",").some((part) => mediaType(part) === PROTOBUF);

export function encodeBody<Desc extends DescMessage>(
  schema: Desc,
  message: MessageShape<Desc>,
  protobuf: boolean,
): { body: Uint8Array<ArrayBuffer> | string; contentType: string } {
  return protobuf
    ? { body: toBinary(schema, message) as Uint8Array<ArrayBuffer>, contentType: PROTOBUF }
    : { body: JSON.stringify(toJson(schema, message)), contentType: JSON_TYPE };
}

// An empty body is the empty message, so that requests without fields can omit it.
// Requests are strict (an unknown JSON field is a mistake of the caller), while clients pass
// ignoreUnknownFields so that responses from a newer server still decode.
export function decodeBody<Desc extends DescMessage>(
  schema: Desc,
  contentType: string | null | undefined,
  body: Uint8Array,
  { ignoreUnknownFields = false }: { ignoreUnknownFields?: boolean } = {},
): MessageShape<Desc> {
  const type = mediaType(contentType);
  if (body.length === 0) return fromJson(schema, {});
  if (type === PROTOBUF) {
    try {
      return fromBinary(schema, body);
    } catch (e) {
      throw new HttpCodecError(400, `invalid protobuf body: ${(e as Error).message}`);
    }
  }
  if (type === JSON_TYPE) {
    let json: JsonValue;
    try {
      json = JSON.parse(new TextDecoder().decode(body));
    } catch {
      throw new HttpCodecError(400, "invalid JSON body");
    }
    return parseJson(schema, json, ignoreUnknownFields);
  }
  throw new HttpCodecError(
    415,
    `unsupported Content-Type "${type}"; use ${PROTOBUF} or ${JSON_TYPE}`,
  );
}

function parseJson<Desc extends DescMessage>(
  schema: Desc,
  json: JsonValue,
  ignoreUnknownFields = false,
): MessageShape<Desc> {
  try {
    return fromJson(schema, json, { ignoreUnknownFields });
  } catch (e) {
    throw new HttpCodecError(400, (e as Error).message);
  }
}

// The JSON form of the fields bound from the path and the query string. Query keys are JSON field
// names (lowerCamelCase); a repeated field takes the key once per element.
export function requestFromParams<Desc extends DescMessage>(
  schema: Desc,
  pathParams: Record<string, string>,
  query: URLSearchParams,
): MessageShape<Desc> {
  const json: JsonObject = {};
  for (const key of new Set(query.keys())) {
    const field = schema.fields.find((f) => f.jsonName === key || f.name === key);
    if (!field) throw new HttpCodecError(400, `unknown query parameter "${key}"`);
    // The JSON form wants booleans, not strings; anything but "true" and "false" fails in fromJson.
    const isBool =
      (field.fieldKind === "scalar" || field.fieldKind === "list") &&
      field.scalar === ScalarType.BOOL;
    const values = query
      .getAll(key)
      .map((v): JsonValue => (isBool && (v === "true" || v === "false") ? v === "true" : v));
    json[field.jsonName] = field.fieldKind === "list" ? values : (values.at(-1) as JsonValue);
  }
  for (const [name, value] of Object.entries(pathParams)) {
    const field = schema.fields.find((f) => f.name === name);
    if (field) json[field.jsonName] = value;
  }
  return parseJson(schema, json);
}

// The other way around, for the client: the path with its placeholders filled in, and the query
// string (GET) or the body (POST) with the rest.
export function requestToHttp<Desc extends DescMessage>(
  route: Pick<Route, "method" | "path" | "pathParams">,
  schema: Desc,
  message: MessageShape<Desc>,
  protobuf: boolean,
): { path: string; body?: { body: Uint8Array<ArrayBuffer> | string; contentType: string } } {
  const json = toJson(schema, message) as JsonObject;
  const path = fillPath(route, schema, json);
  if (route.method === "POST") return { path, body: encodeBody(schema, message, protobuf) };
  const query = queryOf(schema, json, new Set(route.pathParams));
  const qs = query.toString();
  return { path: qs ? `${path}?${qs}` : path };
}

function fillPath(
  route: Pick<Route, "path" | "pathParams">,
  schema: DescMessage,
  json: JsonObject,
): string {
  let path = route.path;
  for (const name of route.pathParams) {
    const field = schema.fields.find((f) => f.name === name);
    const value = field ? json[field.jsonName] : undefined;
    if (value === undefined || value === "") {
      throw new Error(`${schema.typeName}.${name} is required for ${route.path}`);
    }
    path = path.replace(`{${name}}`, encodeURIComponent(String(value)));
  }
  return path;
}

// The fields that are not in the path, as a query string.
function queryOf(schema: DescMessage, json: JsonObject, bound: Set<string>): URLSearchParams {
  const query = new URLSearchParams();
  for (const field of schema.fields) {
    const value = json[field.jsonName];
    if (bound.has(field.name) || value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v === "object" && v !== null) {
        throw new Error(`${schema.typeName}.${field.name} cannot be sent in a query string`);
      }
      query.append(field.jsonName, String(v));
    }
  }
  return query;
}
