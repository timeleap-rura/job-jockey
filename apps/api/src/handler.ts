import { CognitoJwtVerifier } from "aws-jwt-verify";
import { handle } from "hono/aws-lambda";
import { createApp } from "./app.ts";

const userPoolId = process.env.COGNITO_USER_POOL_ID;
if (!userPoolId) throw new Error("COGNITO_USER_POOL_ID must be set");

// clientId: null accepts access tokens of every app client in the pool (SPA and M2M clients);
// authorization is decided by roles/scopes, not by which client issued the token.
const verifier = CognitoJwtVerifier.create({ userPoolId, tokenUse: "access", clientId: null });

export const handler = handle(createApp({ verifier }));
