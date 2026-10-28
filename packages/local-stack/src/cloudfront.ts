import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

type CloudFrontHeaders = Record<string, { value: string }>;
type CloudFrontRequest = { method: string; uri: string; headers: CloudFrontHeaders };
type ViewerRequestFunction = (event: { request: CloudFrontRequest }) => CloudFrontRequest;

// The viewer request function infra/modules/frontend deploys on /api/*, run as is.
const viewerRequest = runInNewContext(
  `${readFileSync(new URL("../../../infra/modules/frontend/api-request.js", import.meta.url), "utf8")}\nhandler`,
) as ViewerRequestFunction;

// What the origin access control puts in Authorization: a SigV4 signature, never a bearer token.
const SIGNATURE =
  "AWS4-HMAC-SHA256 Credential=LOCAL/cloudfront, SignedHeaders=host, Signature=local";

const sha256Hex = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

// What happens to /api/* on its way from CloudFront to the API's function URL: the viewer request
// function, then the origin access control, which signs the request in Authorization with the
// payload hash the caller sent, and the function URL, which refuses a body that does not match it.
export const throughCloudFront =
  (origin: (request: Request) => Response | Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    const headers: CloudFrontHeaders = {};
    request.headers.forEach((value, name) => {
      headers[name] = { value };
    });
    const viewed = viewerRequest({
      request: { method: request.method, uri: new URL(request.url).pathname, headers },
    });
    const forwarded = new Headers();
    for (const [name, { value }] of Object.entries(viewed.headers)) forwarded.set(name, value);
    forwarded.set("authorization", SIGNATURE);

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : undefined;
    if (body && forwarded.get("x-amz-content-sha256") !== sha256Hex(body)) {
      return Response.json(
        {
          Message: "The request signature we calculated does not match the signature you provided.",
        },
        { status: 403 },
      );
    }
    return origin(new Request(request.url, { method: request.method, headers: forwarded, body }));
  };
