import { mdb } from "@/server/db";
import { backendStatus } from "@/server/env";
import { json } from "@/server/http";

/*
 * GET /api/health — which backend services are connected, and whether the database answers, is a
 * replica set (transactions need one) and has its collections set up. Shows names of missing settings
 * only, never their values.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  const status = backendStatus();
  let database: { ok: boolean; replicaSet?: string | null; collections?: string[]; error?: string } = { ok: false, error: "MONGODB_URI is not set" };
  if (status.database) {
    try {
      const d = await mdb();
      const hello = await d.admin().command({ hello: 1 });
      const collections = (await d.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).sort();
      const replicaSet = typeof hello.setName === "string" ? hello.setName : null;
      const setUp = collections.includes("schema_info") && collections.includes("users");
      database = {
        ok: !!replicaSet && setUp,
        replicaSet,
        collections,
        ...(!setUp
          ? { error: "Connected, but the database hasn't been set up — run npm run db:migrate" }
          : !replicaSet
            ? { error: "Connected, but MongoDB isn't a replica set, so transactions won't work — see docs/MONGODB_SETUP.md" }
            : {}),
      };
    } catch {
      database = { ok: false, error: "Can't connect — check MONGODB_URI" };
    }
  }
  return json({
    ok: database.ok && status.auth && status.storage,
    database,
    auth: status.auth,
    storage: status.storage,
    email: status.email,
    payments: status.payments,
    missing: status.missing,
  });
}
