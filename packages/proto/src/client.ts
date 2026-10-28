// A typed client of the API: one method per RPC, sending binary protobuf to the path of its (http)
// option and decoding the response, or throwing ApiError with the server's message.
import {
  create,
  type DescMessage,
  type MessageInitShape,
  type MessageShape,
} from "@bufbuild/protobuf";
import type { GenService, GenServiceMethods } from "@bufbuild/protobuf/codegenv2";
import { ErrorSchema } from "./gen/jobjockey/v1/common_pb.js";
import { decodeBody, PROTOBUF, requestToHttp } from "./http.ts";
import { routeOf } from "./routes.ts";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

type Headers = Record<string, string>;

// The hex SHA-256 of a request body. CloudFront signs requests to the API's function URL (its
// origin access control) but cannot hash their bodies, so callers send it in this header; the
// function URL rejects bodies without it or that do not match.
export const CONTENT_SHA256 = "x-amz-content-sha256";

export const sha256Hex = async (body: Uint8Array<ArrayBuffer> | string): Promise<string> => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
};

export interface TransportOptions {
  // e.g. "https://jobs.example.com/api/v1".
  baseUrl: string;
  // Sent with every request, e.g. the Authorization header; called per request.
  headers?: () => Headers | Promise<Headers>;
  fetch?: typeof fetch;
}

export interface CallOptions {
  // e.g. Idempotency-Key.
  headers?: Headers;
  signal?: AbortSignal;
}

export type Client<S extends GenServiceMethods> = {
  [K in keyof S]: (
    request?: MessageInitShape<S[K]["input"]>,
    options?: CallOptions,
  ) => Promise<MessageShape<S[K]["output"]>>;
};

export function createClient<S extends GenServiceMethods>(
  service: GenService<S>,
  transport: TransportOptions,
): Client<S> {
  const doFetch = transport.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const client: Record<string, unknown> = {};
  for (const rpc of service.methods) {
    const route = routeOf(rpc);
    client[rpc.localName] = async (
      init: MessageInitShape<DescMessage> | undefined,
      options: CallOptions = {},
    ) => {
      const request = create(rpc.input, init);
      const { path, body } = requestToHttp(route, rpc.input, request, true);
      const res = await doFetch(`${transport.baseUrl}${path}`, {
        method: route.method,
        headers: {
          accept: PROTOBUF,
          ...(body
            ? { "content-type": body.contentType, [CONTENT_SHA256]: await sha256Hex(body.body) }
            : {}),
          ...(await transport.headers?.()),
          ...options.headers,
        },
        ...(body ? { body: body.body } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const bytes = new Uint8Array(await res.arrayBuffer());
      const contentType = res.headers.get("content-type");
      if (!res.ok) {
        let message = res.statusText || `HTTP ${res.status}`;
        try {
          message = decodeBody(ErrorSchema, contentType, bytes).message || message;
        } catch {
          // Not one of our errors (e.g. from a proxy); keep the status text.
        }
        throw new ApiError(res.status, message);
      }
      try {
        return decodeBody(rpc.output, contentType, bytes, { ignoreUnknownFields: true });
      } catch (e) {
        // Not the caller's mistake, whatever the codec says: the server answered something else.
        throw new ApiError(502, `invalid response: ${(e as Error).message}`);
      }
    };
  }
  return client as Client<S>;
}
