// Switches who the local IdP signs in next, e.g.
//   pnpm dev:user alice viewer
//   pnpm dev:user bob            (no roles: every API call is forbidden)
// Sign out of the console (or open a private window) for it to take effect.
import { LOCAL_API_PORT } from "./constants.ts";

const [username, ...roles] = process.argv.slice(2);
if (!username) {
  console.error("usage: pnpm dev:user <username> [role...]   roles: viewer, operator");
  process.exit(1);
}
const res = await fetch(`http://localhost:${LOCAL_API_PORT}/__dev/user`, {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ username, roles }),
});
if (!res.ok) throw new Error(`failed to switch user: ${res.status} (is pnpm dev running?)`);
console.log(`next sign-in: ${username} [${roles.join(", ")}]`);
