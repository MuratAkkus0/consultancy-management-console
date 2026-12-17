// Production wiring of the demo-login core: better-auth's adapter and hasher
// (like the demo seed), drizzle for status/sessions, a JSON state file, the
// real mailer. Not unit-tested; the logic is in ./core.ts.
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { desc, eq } from "drizzle-orm";
import { env } from "../../config/env.js";
import { db, sessions, users } from "../../db/index.js";
import { auth } from "../../lib/auth.js";
import { isRecipientAllowed, sendMail } from "../../lib/email/mailer.js";
import type { DemoLoginDeps, LoginState } from "./core.js";

const userIdOf = async (email: string) =>
  (
    await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1)
  )[0]?.id;

export const buildDeps = (): DemoLoginDeps => {
  const stateFile = env.DEMO_LOGIN_STATE_FILE;
  if (!stateFile) throw new Error("DEMO_LOGIN_STATE_FILE is not set.");

  return {
    config: {
      enabled: env.DEMO_LOGIN_ENABLED,
      webHost: env.APP_WEB_HOST,
      webUrl: env.APP_WEB_URL,
      credentialTo: env.DEMO_LOGIN_CREDENTIAL_TO,
    },
    readState: async (): Promise<LoginState> => {
      try {
        return JSON.parse(await readFile(stateFile, "utf8")) as LoginState;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return { logins: [] };
        }
        throw err;
      }
    },
    writeState: async (state) => {
      await mkdir(dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      // mode only applies to a new file; a stale .tmp keeps its old one.
      await chmod(tmp, 0o600);
      await rename(tmp, stateFile);
    },
    createUser: async ({ email, name, password, role }) => {
      const ctx = await auth.$context;
      const user = await ctx.internalAdapter.createUser(
        {
          email,
          name,
          emailVerified: true,
          firstName: "Demo",
          lastName: name.replace("Demo ", ""),
          role,
          status: "active",
          preferredLanguage: "de",
          timezone: "Europe/Berlin",
        },
        { method: "admin" },
      );
      await ctx.internalAdapter.linkAccount({
        userId: user.id,
        providerId: "credential",
        accountId: user.id,
        password: await ctx.password.hash(password),
      });
    },
    deactivateUser: async (email) => {
      const rows = await db
        .update(users)
        .set({ status: "inactive" })
        .where(eq(users.email, email))
        .returning({ id: users.id });
      return rows.length > 0;
    },
    deleteSessions: async (email) => {
      const id = await userIdOf(email);
      if (id) await db.delete(sessions).where(eq(sessions.userId, id));
    },
    lastSessionAt: async (email) => {
      const id = await userIdOf(email);
      if (!id) return null;
      const [row] = await db
        .select({ at: sessions.createdAt })
        .from(sessions)
        .where(eq(sessions.userId, id))
        .orderBy(desc(sessions.createdAt))
        .limit(1);
      return row?.at ?? null;
    },
    userStatus: async (email) =>
      (
        await db
          .select({ status: users.status })
          .from(users)
          .where(eq(users.email, email))
          .limit(1)
      )[0]?.status ?? null,
    isRecipientAllowed: (address) => isRecipientAllowed(address),
    sendMail,
    // 24 random bytes -> 32 URL-safe characters.
    generatePassword: () => randomBytes(24).toString("base64url"),
    now: () => new Date(),
  };
};
