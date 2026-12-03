// Messages API: role guards, conversation-membership scoping, sender
// ownership on edit/delete, and the socket/push side effects of a send.
// The database is the SQL-recording fake (src/test/fake-db.ts).
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { emit, to, notifyNewMessage } = vi.hoisted(() => {
  const emit = vi.fn();
  return {
    emit,
    to: vi.fn(() => ({ emit })),
    notifyNewMessage: vi.fn(),
  };
});

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);
vi.mock("../../lib/socket.js", () => ({
  getIo: () => ({ to }),
  initSocket: vi.fn(),
}));
vi.mock("../notifications/push.notifications.js", () => ({
  notifyNewMessage,
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const conversationId = ids.entity;
const messageId = ids.entity2;
const base = `/api/v1/conversations/${conversationId}/messages`;
const room = `conversation:${conversationId}`;

const conversation = {
  id: conversationId,
  userAId: ids.student,
  userBId: ids.consultant,
  deletedAt: null,
};
const foreignConversation = {
  ...conversation,
  userAId: ids.otherStudent,
  userBId: ids.otherConsultant,
};
const assignment = { id: "a1" };
const message = {
  id: messageId,
  conversationId,
  senderId: ids.student,
  body: "hello",
  deletedAt: null,
};

// The two membership queries every message route runs first.
const asMember = () => fakeDb.queue(conversation, assignment);

const expectNoSideEffects = () => {
  expect(fakeDb.writes).toHaveLength(0);
  expect(to).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  expect(notifyNewMessage).not.toHaveBeenCalled();
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

describe("GET /conversations/:conversationId/messages", () => {
  it("401 without a session", async () => {
    const res = await request(server).get(base);
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).get(base);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid conversation id", async () => {
    signInAs("student");
    const res = await request(server).get(
      "/api/v1/conversations/nope/messages",
    );
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on an over-limit page size", async () => {
    signInAs("student");
    const res = await request(server).get(`${base}?limit=101`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 when the caller is not a participant", async () => {
    signInAs("student");
    fakeDb.queue(foreignConversation);

    const res = await request(server).get(base);

    expect(res.status).toBe(404);
    expect(fakeDb.find(/from "messages"/)).toHaveLength(0);
  });

  it("404 when the assignment behind the conversation has ended", async () => {
    signInAs("consultant");
    fakeDb.queue(conversation);

    const res = await request(server).get(base);

    expect(res.status).toBe(404);
    expect(fakeDb.find(/from "messages"/)).toHaveLength(0);
  });

  it("lists live messages with senders, newest first", async () => {
    signInAs("student");
    asMember().queue([message], 1);

    const res = await request(server).get(`${base}?page=2&limit=10`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [message],
      pagination: { page: 2, limit: 10, total: 1 },
    });
    const [, assignmentCheck, list, count] = fakeDb.queries;
    expect(assignmentCheck!.params).toEqual(
      expect.arrayContaining([ids.student, ids.consultant]),
    );
    expect(list!.sql).toMatch(/from "messages"/);
    expect(list!.sql).toMatch(
      /where \("messagesTable"\."conversation_id" = \$\d+ and "messagesTable"\."deleted_at" is null\)/,
    );
    expect(list!.sql).toMatch(/as "sender"/);
    expect(list!.sql).toMatch(/order by "messagesTable"\."created_at" desc/);
    expect(list!.params).toEqual(
      expect.arrayContaining([conversationId, 10, 10]),
    );
    expect(count!.params).toEqual([conversationId]);
  });
});

describe("POST /conversations/:conversationId/messages", () => {
  it("401 without a session", async () => {
    const res = await request(server).post(base).send({ body: "hi" });
    expect(res.status).toBe(401);
    expectNoSideEffects();
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).post(base).send({ body: "hi" });
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
    expectNoSideEffects();
  });

  it.each([{}, { body: "" }, { body: 42 }])(
    "400 on an invalid body %j",
    async (body) => {
      signInAs("student");
      const res = await request(server).post(base).send(body);
      expect(res.status).toBe(400);
      expect(fakeDb.queries).toHaveLength(0);
      expectNoSideEffects();
    },
  );

  // Regression (fixed in this PR): the POST route had no
  // validateParams(baseMessagesParamsSchema), so a malformed conversationId
  // reached Postgres (uuid cast error -> 500) instead of a 400.
  it("400 on a non-uuid conversation id", async () => {
    signInAs("student");
    const res = await request(server)
      .post("/api/v1/conversations/nope/messages")
      .send({ body: "hi" });
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 (no insert, no emit, no push) for a non-participant", async () => {
    signInAs("student");
    fakeDb.queue(foreignConversation);

    const res = await request(server).post(base).send({ body: "hi" });

    expect(res.status).toBe(404);
    expectNoSideEffects();
  });

  it("404 for an unknown conversation", async () => {
    signInAs("student");
    const res = await request(server).post(base).send({ body: "hi" });
    expect(res.status).toBe(404);
    expectNoSideEffects();
  });

  it("stores the message as the session user, bumps the conversation and fans out", async () => {
    signInAs("student");
    asMember().queue([message], [conversation]);

    const res = await request(server)
      .post(base)
      .send({ body: "hello", senderId: ids.otherStudent });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(message);
    const [insert, touch] = fakeDb.writes;
    expect(insert!.sql).toMatch(/^insert into "messages"/);
    // senderId always comes from the session, never from the body.
    expect(insert!.params).toEqual(
      expect.arrayContaining([conversationId, ids.student, "hello"]),
    );
    expect(insert!.params).not.toContain(ids.otherStudent);
    expect(touch!.sql).toMatch(
      /^update "conversations" set .*"last_message_at"/,
    );
    expect(touch!.sql).toMatch(/"deleted_at" is null/);
    expect(touch!.params).toContain(conversationId);

    expect(to).toHaveBeenCalledWith(room);
    expect(emit).toHaveBeenCalledWith("message:new", message);
    expect(notifyNewMessage).toHaveBeenCalledWith(message);
  });

  it("does not emit or notify when no message row comes back", async () => {
    signInAs("consultant");
    asMember().queue([], [conversation]);

    const res = await request(server).post(base).send({ body: "hello" });

    expect(res.status).toBe(200);
    expect(to).not.toHaveBeenCalled();
    expect(notifyNewMessage).not.toHaveBeenCalled();
  });

  it("500 and no fan-out when the insert fails", async () => {
    signInAs("student");
    asMember().queue(new Error("boom"));

    const res = await request(server).post(base).send({ body: "hello" });

    expect(res.status).toBe(500);
    expect(to).not.toHaveBeenCalled();
    expect(notifyNewMessage).not.toHaveBeenCalled();
  });
});

describe("PATCH /conversations/:conversationId/messages/:id", () => {
  const path = `${base}/${messageId}`;

  it("401 without a session", async () => {
    const res = await request(server).patch(path).send({ body: "x" });
    expect(res.status).toBe(401);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).patch(path).send({ body: "x" });
    expect(res.status).toBe(403);
    expectNoSideEffects();
  });

  it("400 on a non-uuid message id", async () => {
    signInAs("student");
    const res = await request(server).patch(`${base}/nope`).send({ body: "x" });
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on an empty body", async () => {
    signInAs("student");
    const res = await request(server).patch(path).send({ body: "" });
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 (no update) for a non-participant", async () => {
    signInAs("student");
    fakeDb.queue(foreignConversation);

    const res = await request(server).patch(path).send({ body: "x" });

    expect(res.status).toBe(404);
    expectNoSideEffects();
  });

  it("404 when the message is not the caller's own (update matched nothing)", async () => {
    signInAs("consultant");
    asMember();

    const res = await request(server).patch(path).send({ body: "edited" });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Message not found.");
    const [update] = fakeDb.writes;
    expect(update!.params).toEqual(
      expect.arrayContaining([conversationId, messageId, ids.consultant]),
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it("edits the caller's own live message and broadcasts it", async () => {
    signInAs("student");
    const edited = { ...message, body: "edited" };
    asMember().queue([edited]);

    const res = await request(server).patch(path).send({ body: "edited" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(edited);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "messages" set .*"body"/);
    expect(update!.sql).toMatch(/"sender_id" = \$\d+/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(
      expect.arrayContaining([
        "edited",
        conversationId,
        messageId,
        ids.student,
      ]),
    );
    expect(to).toHaveBeenCalledWith(room);
    expect(emit).toHaveBeenCalledWith("message:edit", edited);
  });
});

describe("DELETE /conversations/:conversationId/messages/:id (soft)", () => {
  const path = `${base}/${messageId}`;

  it("401 without a session", async () => {
    const res = await request(server).delete(path);
    expect(res.status).toBe(401);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).delete(path);
    expect(res.status).toBe(403);
    expectNoSideEffects();
  });

  it("400 on a non-uuid message id", async () => {
    signInAs("student");
    const res = await request(server).delete(`${base}/nope`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 (no update) for a non-participant", async () => {
    signInAs("student");
    fakeDb.queue(foreignConversation);

    const res = await request(server).delete(path);

    expect(res.status).toBe(404);
    expectNoSideEffects();
  });

  it("404 when the message is someone else's", async () => {
    signInAs("student");
    asMember();

    const res = await request(server).delete(path);

    expect(res.status).toBe(404);
    expect(fakeDb.writes[0]!.params).toContain(ids.student);
    expect(emit).not.toHaveBeenCalled();
  });

  it("soft-deletes the caller's own message and broadcasts it", async () => {
    signInAs("student");
    const deleted = { ...message, deletedAt: "2026-01-01T00:00:00.000Z" };
    asMember().queue([deleted]);

    const res = await request(server).delete(path);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(deleted);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "messages" set .*"deleted_at" = /);
    expect(update!.params).toEqual(
      expect.arrayContaining([conversationId, messageId, ids.student]),
    );
    expect(emit).toHaveBeenCalledWith("message:delete", deleted);
  });
});

describe("DELETE /conversations/:conversationId/messages/:id/permanent", () => {
  const path = `${base}/${messageId}/permanent`;

  it("401 without a session", async () => {
    const res = await request(server).delete(path);
    expect(res.status).toBe(401);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).delete(path);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid message id", async () => {
    signInAs("consultant");
    const res = await request(server).delete(`${base}/nope/permanent`);
    expect(res.status).toBe(400);
  });

  it("404 (no delete) for a non-participant", async () => {
    signInAs("consultant");
    fakeDb.queue(foreignConversation);

    const res = await request(server).delete(path);

    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("404 when the message is someone else's", async () => {
    signInAs("consultant");
    asMember();

    const res = await request(server).delete(path);

    expect(res.status).toBe(404);
    expect(fakeDb.writes[0]!.sql).toMatch(/^delete from "messages"/);
    expect(fakeDb.writes[0]!.params).toContain(ids.consultant);
  });

  it("removes the caller's own message", async () => {
    signInAs("consultant");
    const own = { ...message, senderId: ids.consultant };
    asMember().queue([own]);

    const res = await request(server).delete(path);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(own);
    expect(fakeDb.writes[0]!.params).toEqual([
      conversationId,
      messageId,
      ids.consultant,
    ]);
    // Permanent deletes are not broadcast.
    expect(emit).not.toHaveBeenCalled();
  });
});
