export const CONSOLE_PORT = 4173;
export const IDP_PORT = 4174;
export const CONSOLE_URL = `http://localhost:${CONSOLE_PORT}`;
export const IDP_URL = `http://localhost:${IDP_PORT}`;
export const SPA_CLIENT_ID = "e2e-spa";
export const M2M_CLIENT_ID = "e2e-m2m";

export interface TestUser {
  username: string;
  roles: string[];
}
