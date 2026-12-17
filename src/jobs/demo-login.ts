// Prospect logins for the German demo (AKK-1049):
//
//   node dist/jobs/demo-login.js create --label p01 [--days 14] [--role admin]
//   node dist/jobs/demo-login.js revoke --label p01
//   node dist/jobs/demo-login.js expire
//   node dist/jobs/demo-login.js list
//
// Refuses to run unless DEMO_LOGIN_ENABLED=true and APP_WEB_HOST is
// demo.akkusstudio.com. The password of a new login is e-mailed to
// DEMO_LOGIN_CREDENTIAL_TO only and never printed. Needs
// DEMO_LOGIN_STATE_FILE (absolute path, JSON). Rules and tests: ./demo-login/core.ts.
//
// Exit 0: done. 2: refused or failed. 1: Node gave up (invalid .env, crash).
import { parseArgs } from "node:util";
import { closeDb } from "../db/db.js";
import {
  createLogin,
  DemoLoginError,
  expireLogins,
  listLogins,
  revokeLogin,
} from "./demo-login/core.js";
import { buildDeps } from "./demo-login/real.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    label: { type: "string" },
    days: { type: "string" },
    role: { type: "string" },
  },
});

let exitCode = 0;
try {
  const deps = buildDeps();
  switch (positionals[0]) {
    case "create": {
      const r = await createLogin(deps, values);
      console.log(`label=${r.label} user=${r.user} expires=${r.expiresAt}`);
      break;
    }
    case "revoke": {
      const r = await revokeLogin(deps, values);
      console.log(`revoked label=${r.label}`);
      break;
    }
    case "expire": {
      const r = await expireLogins(deps);
      console.log(`expired=${r.expired}`);
      break;
    }
    case "list":
      console.table(await listLogins(deps));
      break;
    default:
      throw new DemoLoginError("Usage: demo-login <create|revoke|expire|list> [--label pNN]");
  }
} catch (err) {
  console.error(err instanceof DemoLoginError ? err.message : "demo-login failed (see the service log).");
  if (!(err instanceof DemoLoginError)) console.error((err as Error).name);
  exitCode = 2;
}

await closeDb().catch(() => undefined);
process.exitCode = exitCode;
