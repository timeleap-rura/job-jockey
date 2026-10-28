// Viewer request of /api/*. The origin access control signs the request to the API's function URL
// in the Authorization header, overwriting the caller's bearer token, so the token travels in
// X-Forwarded-Authorization instead, which only this function sets.
// biome-ignore lint/correctness/noUnusedVariables: CloudFront calls it.
function handler(event) {
  var request = event.request;
  var authorization = request.headers.authorization;
  if (authorization) {
    request.headers["x-forwarded-authorization"] = { value: authorization.value };
  } else {
    delete request.headers["x-forwarded-authorization"];
  }
  return request;
}
