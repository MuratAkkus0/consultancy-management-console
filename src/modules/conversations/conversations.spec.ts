// Conversations API + socket handlers: role guards, participant scoping and
// the consultant-student assignment check. The database is the SQL-recording
// fake (src/test/fake-db.ts).
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import type { AppSocket } from "../../types/socket.js";
import { registerConversationsSocket } from "./conversations.socket.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const conversationId = ids.entity;
// userAId is always the lexicographically smaller id.
const conversation = {
  id: conversationId,
  userAId: ids.student,
  userBId: ids.consultant,
  lastMessageAt: null,
  deletedAt: null,
};
const foreignConversation = {
  ...conversation,
  userAId: ids.otherStudent,
  userBId: ids.otherConsultant,
};
const assignment = {
  id: ids.entity2,
  consultantId: ids.consultant,
  studentId: ids.student,
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
});

describe("GET /api/v1/conversations", () => {
  it("401 without a session", async () => {
    const res = await request(server).get("/api/v1/conversations");
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an admin (not a conversation role)", async () => {
    signInAs("admin");
    const res = await request(server).get("/api/v1/conversations");
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an unknown role", async () => {
    signInAs("superuser");
    const res = await request(server).get("/api/v1/conversations");
    expect(res.status).toBe(403);
  });

  it("400 on an invalid page", async () => {
    signInAs("student");
    const res = await request(server).get("/api/v1/conversations?page=0");
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("lists only the caller's live conversations", async () => {
    signInAs("consultant");
    fakeDb.queue([conversation], 1);

    const res = await request(server).get(
      "/api/v1/conversations?page=3&limit=2",
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [conversation], total: 1 });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/from "conversations"/);
    expect(list!.sql).toMatch(/"user_a_id" = \$\d+ or .*"user_b_id" = \$\d+/);
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.sql).toMatch(/order by .*"last_message_at" desc/);
    expect(list!.params).toEqual([ids.consultant, ids.consultant, 2, 4]);
    expect(count!.sql).toMatch(/count\(\*\)/);
    expect(count!.params).toEqual([ids.consultant, ids.consultant]);
  });
});

describe("GET /api/v1/conversations/:id", () => {
  const path = `/api/v1/conversations/${conversationId}`;

  it("401 without a session", async () => {
    const res = await request(server).get(path);
    expect(res.status).toBe(401);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).get(path);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("student");
    const res = await request(server).get("/api/v1/conversations/nope");
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("returns the conversation to a participant with an active assignment", async () => {
    signInAs("student");
    fakeDb.queue(conversation, assignment);

    const res = await request(server).get(path);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(conversation);
    const [lookup, assignmentCheck] = fakeDb.queries;
    expect(lookup!.sql).toMatch(/from "conversations"/);
    expect(lookup!.sql).toMatch(/"deleted_at" is null/);
    expect(lookup!.params).toContain(conversationId);
    expect(assignmentCheck!.sql).toMatch(/from "consultant_assignments"/);
    expect(assignmentCheck!.sql).toMatch(/"deleted_at" is null/);
    // Both orientations of the pair are checked, so the caller is in params.
    expect(assignmentCheck!.params).toEqual(
      expect.arrayContaining([ids.student, ids.consultant]),
    );
  });

  it("404 when the conversation does not exist", async () => {
    signInAs("student");
    const res = await request(server).get(path);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Conversation not found.");
    expect(fakeDb.queries).toHaveLength(1);
  });

  it("404 when the caller is not a participant", async () => {
    signInAs("student");
    fakeDb.queue(foreignConversation, assignment);

    const res = await request(server).get(path);

    expect(res.status).toBe(404);
    // Rejected before the assignment lookup.
    expect(fakeDb.queries).toHaveLength(1);
  });

  it("404 when the consultant-student assignment has ended", async () => {
    signInAs("consultant");
    fakeDb.queue(conversation);

    const res = await request(server).get(path);

    expect(res.status).toBe(404);
    expect(fakeDb.find(/consultant_assignments/)).toHaveLength(1);
  });
});

describe("POST /api/v1/conversations", () => {
  const path = "/api/v1/conversations";

  it("401 without a session", async () => {
    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.student });
    expect(res.status).toBe(401);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.student });
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([{}, { otherUserId: "not-a-uuid" }])(
    "400 on an invalid body %j",
    async (body) => {
      signInAs("consultant");
      const res = await request(server).post(path).send(body);
      expect(res.status).toBe(400);
      expect(fakeDb.queries).toHaveLength(0);
    },
  );

  it("400 when starting a conversation with yourself", async () => {
    signInAs("consultant");
    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.consultant });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(
      "You cannot start a conversation with yourself.",
    );
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 when the other user is not an assigned counterpart", async () => {
    signInAs("consultant");
    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.otherStudent });

    expect(res.status).toBe(404);
    const [check] = fakeDb.queries;
    expect(check!.sql).toMatch(/from "consultant_assignments"/);
    expect(check!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.otherStudent]),
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("creates the conversation with the pair in canonical order", async () => {
    signInAs("consultant");
    fakeDb.queue(assignment, [conversation]);

    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.student });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(conversation);
    const [insert] = fakeDb.writes;
    expect(insert!.sql).toMatch(/^insert into "conversations"/);
    // student id sorts before the consultant id -> user_a / user_b.
    const a = insert!.params.indexOf(ids.student);
    const b = insert!.params.indexOf(ids.consultant);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
  });

  it("orders the pair the same way when the student starts it", async () => {
    signInAs("student");
    fakeDb.queue(assignment, [conversation]);

    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.consultant });

    expect(res.status).toBe(200);
    const [insert] = fakeDb.writes;
    expect(insert!.params.indexOf(ids.student)).toBeLessThan(
      insert!.params.indexOf(ids.consultant),
    );
  });

  it("409 when the pair already has a conversation", async () => {
    signInAs("student");
    fakeDb.queue(
      assignment,
      Object.assign(new Error("duplicate"), { code: "23505" }),
    );

    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.consultant });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "A conversation with this pair already exists.",
    );
  });

  it("500 on any other database error", async () => {
    signInAs("student");
    fakeDb.queue(assignment, new Error("boom"));

    const res = await request(server)
      .post(path)
      .send({ otherUserId: ids.consultant });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
  });
});

describe("DELETE /api/v1/conversations/:id (soft)", () => {
  const path = `/api/v1/conversations/${conversationId}`;

  it("401 without a session", async () => {
    const res = await request(server).delete(path);
    expect(res.status).toBe(401);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).delete(path);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("student");
    const res = await request(server).delete("/api/v1/conversations/x");
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 when the conversation does not exist", async () => {
    signInAs("student");
    const res = await request(server).delete(path);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("404 (and no update) when the caller is not a participant", async () => {
    signInAs("student");
    fakeDb.queue([
      {
        userAId: foreignConversation.userAId,
        userBId: foreignConversation.userBId,
      },
    ]);

    const res = await request(server).delete(path);

    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("marks the conversation deleted for a participant", async () => {
    signInAs("consultant");
    const deleted = { ...conversation, deletedAt: "2026-01-01T00:00:00.000Z" };
    fakeDb.queue(
      [{ userAId: conversation.userAId, userBId: conversation.userBId }],
      [deleted],
    );

    const res = await request(server).delete(path);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(deleted);
    const [lock, update] = fakeDb.queries;
    expect(lock!.sql).toMatch(/for update$/);
    expect(lock!.params).toEqual([conversationId]);
    expect(update!.sql).toMatch(
      /^update "conversations" set .*"deleted_at" = \$\d+ where .*"deleted_at" is null/,
    );
    expect(update!.params).toContain(conversationId);
  });
});

describe("DELETE /api/v1/conversations/:id/permanent", () => {
  const path = `/api/v1/conversations/${conversationId}/permanent`;

  it("401 without a session", async () => {
    const res = await request(server).delete(path);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "student"])("403 for a %s", async (role) => {
    signInAs(role);
    const res = await request(server).delete(path);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(
      "/api/v1/conversations/x/permanent",
    );
    expect(res.status).toBe(400);
  });

  it("404 for an unknown conversation", async () => {
    signInAs("admin");
    const res = await request(server).delete(path);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("removes the row for an admin", async () => {
    signInAs("admin");
    fakeDb.queue([conversation], [conversation]);

    const res = await request(server).delete(path);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(conversation);
    const [del] = fakeDb.writes;
    expect(del!.sql).toMatch(/^delete from "conversations"/);
    expect(del!.params).toEqual([conversationId]);
  });
});

describe("conversation socket handlers", () => {
  type Handler = (id: string, ack: ReturnType<typeof vi.fn>) => void;

  const makeSocket = (userId: string) => {
    const handlers = new Map<string, Handler>();
    const socket = {
      data: { user: { id: userId } },
      join: vi.fn(() => Promise.resolve()),
      leave: vi.fn(() => Promise.resolve()),
      on: vi.fn((event: string, handler: Handler) => {
        handlers.set(event, handler);
      }),
    };
    registerConversationsSocket(socket as unknown as AppSocket);
    const emit = async (event: string, id: string) => {
      const ack = vi.fn();
      handlers.get(event)!(id, ack);
      await vi.waitFor(() => expect(ack).toHaveBeenCalled());
      return ack;
    };
    return { socket, emit };
  };

  it("registers join and leave handlers", () => {
    const { socket } = makeSocket(ids.student);
    expect(socket.on.mock.calls.map(([event]) => event)).toEqual([
      "conversation:join",
      "conversation:leave",
    ]);
  });

  it("join rejects a non-uuid id without touching the database", async () => {
    const { socket, emit } = makeSocket(ids.student);
    const ack = await emit("conversation:join", "nope");
    expect(ack).toHaveBeenCalledWith({
      ok: false,
      error: "conversationId must be a valid uuid.",
    });
    expect(socket.join).not.toHaveBeenCalled();
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("join lets a participant into the conversation room", async () => {
    fakeDb.queue(conversation, assignment);
    const { socket, emit } = makeSocket(ids.student);

    const ack = await emit("conversation:join", conversationId);

    expect(ack).toHaveBeenCalledWith({ ok: true });
    expect(socket.join).toHaveBeenCalledWith(`conversation:${conversationId}`);
    expect(fakeDb.queries[1]!.params).toEqual(
      expect.arrayContaining([ids.student, ids.consultant]),
    );
  });

  it("join refuses a non-participant", async () => {
    fakeDb.queue(foreignConversation, assignment);
    const { socket, emit } = makeSocket(ids.student);

    const ack = await emit("conversation:join", conversationId);

    expect(ack).toHaveBeenCalledWith({
      ok: false,
      error: "Conversation not found.",
    });
    expect(socket.join).not.toHaveBeenCalled();
  });

  it("join refuses when the assignment has ended", async () => {
    fakeDb.queue(conversation);
    const { socket, emit } = makeSocket(ids.consultant);

    const ack = await emit("conversation:join", conversationId);

    expect(ack).toHaveBeenCalledWith({
      ok: false,
      error: "Conversation not found.",
    });
    expect(socket.join).not.toHaveBeenCalled();
  });

  it("join reports a generic error for non-Error failures", async () => {
    fakeDb.queue(() => {
      // Deliberately not an Error: exercises the handler's fallback message.
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw "socket down";
    });
    const { socket, emit } = makeSocket(ids.student);

    const ack = await emit("conversation:join", conversationId);

    expect(ack).toHaveBeenCalledWith({
      ok: false,
      error: "Could not join the conversation.",
    });
    expect(socket.join).not.toHaveBeenCalled();
  });

  it("leave rejects a non-uuid id", async () => {
    const { socket, emit } = makeSocket(ids.student);
    const ack = await emit("conversation:leave", "nope");
    expect(ack).toHaveBeenCalledWith({
      ok: false,
      error: "conversationId must be a valid uuid.",
    });
    expect(socket.leave).not.toHaveBeenCalled();
  });

  it("leave removes the socket from the room", async () => {
    const { socket, emit } = makeSocket(ids.student);
    const ack = await emit("conversation:leave", conversationId);
    expect(ack).toHaveBeenCalledWith({ ok: true });
    expect(socket.leave).toHaveBeenCalledWith(`conversation:${conversationId}`);
    expect(fakeDb.queries).toHaveLength(0);
  });
});
