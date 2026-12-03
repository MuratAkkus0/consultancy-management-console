// Controls who `requireAuth` sees in route tests. src/lib/auth.ts is replaced
// by `authModuleMock()`, so no Better Auth instance (and no DB) is created.
//
//   vi.mock("../../lib/auth.js", async () =>
//     (await import("../../test/auth-session.js")).authModuleMock());
//   import { signInAs, signOut, ids } from "../../test/auth-session.js";
import type { UserRole } from "../db/types.js";

// Fixed, valid v4 UUIDs so routes guarded by uuid param validation accept them.
export const ids = {
  admin: "00000000-0000-4000-8000-00000000000a",
  consultant: "00000000-0000-4000-8000-00000000000c",
  otherConsultant: "00000000-0000-4000-8000-0000000000cc",
  student: "00000000-0000-4000-8000-000000000005",
  otherStudent: "00000000-0000-4000-8000-000000000055",
  entity: "00000000-0000-4000-8000-0000000000e1",
  entity2: "00000000-0000-4000-8000-0000000000e2",
} as const;

export interface TestUser {
  id: string;
  // Any string, so tests can also send an unknown role.
  role: string;
  status: string;
  email: string;
  name: string;
  firstName: string;
  lastName: string;
}

let current: TestUser | null = null;

export const userFor = (
  role: UserRole | (string & {}),
  over: Partial<TestUser> = {},
): TestUser => ({
  id:
    role === "admin"
      ? ids.admin
      : role === "consultant"
        ? ids.consultant
        : ids.student,
  role,
  status: "active",
  email: `${role}@example.test`,
  name: `${role} user`,
  firstName: role,
  lastName: "user",
  ...over,
});

export const signInAs = (
  role: UserRole | (string & {}),
  over: Partial<TestUser> = {},
) => {
  current = userFor(role, over);
  return current;
};

export const signOut = () => {
  current = null;
};

export const getSession = () =>
  Promise.resolve(
    current
      ? {
          user: current,
          session: { id: "sess-1", userId: current.id, token: "t" },
        }
      : null,
  );

export const authModuleMock = () => ({
  auth: {
    api: { getSession },
    handler: () => Promise.resolve(new Response(null, { status: 404 })),
    options: {},
  },
});
