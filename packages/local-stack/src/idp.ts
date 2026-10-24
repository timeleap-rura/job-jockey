// An OIDC provider standing in for the Cognito user pool. Every sign-in succeeds immediately as
// the "current user", which can be switched at runtime (see routes.ts: PUT /__dev/user).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { AccessTokenVerifier } from "@job-scheduler/api/app";
import { JwtVerifier } from "aws-jwt-verify";
import type { Jwk } from "aws-jwt-verify/jwk";
import type { CognitoAccessTokenPayload } from "aws-jwt-verify/jwt-model";
import { OAuth2Server } from "oauth2-mock-server";
import { DEFAULT_USER, type LocalUser, M2M_CLIENT_ID, SPA_CLIENT_ID } from "./constants.ts";

export interface MockIdp {
  issuer: string;
  verifier: AccessTokenVerifier;
  currentUser(): LocalUser;
  setCurrentUser(user: LocalUser): Promise<void>;
  stop(): Promise<void>;
}

interface PersistedState {
  keys: Record<string, unknown>[];
  user: LocalUser;
}

const loadState = async (file: string): Promise<PersistedState | undefined> => {
  try {
    return JSON.parse(await readFile(file, "utf8")) as PersistedState;
  } catch {
    return undefined;
  }
};

export const startMockIdp = async ({
  port,
  user = DEFAULT_USER,
  stateFile,
}: {
  port: number;
  user?: LocalUser;
  // Keeps the signing key and the current user across restarts (node --watch), so signed-in
  // sessions survive API changes. Without it every start issues a fresh key.
  stateFile?: string;
}): Promise<MockIdp> => {
  const server = new OAuth2Server();
  const persisted = stateFile ? await loadState(stateFile) : undefined;
  let current = persisted?.user ?? user;
  if (persisted?.keys.length) {
    for (const key of persisted.keys) await server.issuer.keys.add(key);
  } else {
    await server.issuer.keys.generate("RS256");
  }

  const save = async () => {
    if (!stateFile) return;
    const state: PersistedState = {
      keys: server.issuer.keys.toJSON(true) as unknown as Record<string, unknown>[],
      user: current,
    };
    await mkdir(dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(state, null, 2));
  };
  await save();

  // Shape the tokens like Cognito access tokens after the pre token generation trigger.
  server.service.on("beforeTokenSigning", (token, req) => {
    const body = req.body as Record<string, string | undefined>;
    token.payload.token_use = "access";
    if (body.grant_type === "client_credentials") {
      token.payload.client_id = M2M_CLIENT_ID;
      token.payload.sub = M2M_CLIENT_ID;
      token.payload.scope = body.scope ?? "";
    } else {
      token.payload.client_id = SPA_CLIENT_ID;
      token.payload.sub = `sub-${current.username}`;
      token.payload.username = current.username;
      token.payload.roles = current.roles;
    }
  });

  await server.start(port, "localhost");
  const issuer = server.issuer.url ?? `http://localhost:${port}`;

  const jwt = JwtVerifier.create({ issuer, audience: null });
  // oauth2-mock-server and aws-jwt-verify declare structurally different JWK types.
  jwt.cacheJwks({ keys: server.issuer.keys.toJSON() as unknown as Jwk[] });

  return {
    issuer,
    verifier: { verify: async (token) => (await jwt.verify(token)) as CognitoAccessTokenPayload },
    currentUser: () => current,
    setCurrentUser: async (u) => {
      current = u;
      await save();
    },
    stop: () => server.stop(),
  };
};
