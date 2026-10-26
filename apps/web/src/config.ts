// Runtime configuration, written to S3 as /config.json by Terraform so one build serves every
// environment.
export interface RuntimeConfig {
  authority: string;
  clientId: string;
  cognitoDomain: string;
  // Set once the Google Workspace SAML IdP is configured; skips the Cognito sign-in page.
  identityProvider: string | null;
  // Link to a trace in the tracing backend, with {traceId} (32 hex digits) or {xrayTraceId}
  // (1-xxxxxxxx-xxxxxxxxxxxxxxxxxxxxxxxx, as the X-Ray console shows it) in it (docs/design.md
  // §2.11). No links when unset.
  traceUrlTemplate?: string | null;
}

// Trace ids are in the X-Ray format already; X-Ray only writes them differently.
const xrayTraceId = (traceId: string) => `1-${traceId.slice(0, 8)}-${traceId.slice(8)}`;

export const traceUrl = (config: RuntimeConfig, traceId: string | undefined) =>
  config.traceUrlTemplate && traceId
    ? config.traceUrlTemplate
        .replaceAll("{traceId}", encodeURIComponent(traceId))
        .replaceAll("{xrayTraceId}", encodeURIComponent(xrayTraceId(traceId)))
    : null;

export const loadConfig = async (): Promise<RuntimeConfig> => {
  const res = await fetch("/config.json", { cache: "no-store" });
  if (!res.ok) throw new Error(`failed to load /config.json: ${res.status}`);
  return (await res.json()) as RuntimeConfig;
};
