import "server-only";
import { authAdminClient, authForRequestClient, type AuthClient } from "./local-auth";

/*
 * The sign-in clients (MongoDB, see ./local-auth.ts). The request client acts for this browser's session
 * cookie; the admin client manages accounts on the server (create, delete, change email or password,
 * reset two-step login). Never imported by client code (this module is `server-only`).
 */

export async function authForRequest(): Promise<AuthClient> {
  return authForRequestClient();
}

export function authAdmin() {
  return authAdminClient();
}
