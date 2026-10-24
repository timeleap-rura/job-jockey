export const LOCAL_API_PORT = 8787;
export const LOCAL_IDP_PORT = 4174;
export const LOCAL_DATABASE_URL = "postgres://job_jockey:job_jockey@localhost:54329/job_jockey";

export const SPA_CLIENT_ID = "local-spa";
export const M2M_CLIENT_ID = "local-m2m";

export interface LocalUser {
  username: string;
  roles: string[];
}

export const DEFAULT_USER: LocalUser = { username: "local_operator", roles: ["operator"] };
