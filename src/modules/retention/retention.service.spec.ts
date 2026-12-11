// Unit tests of the retention service against the SQL-recording fake
// database; the real-database behaviour is in retention.db.spec.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
const helpers = vi.hoisted(() => ({
  anonymizeUserInTx: vi.fn(),
  purgeStudentDocumentsInTx: vi.fn(),
  appendErasure: vi.fn(),
  sendPushToUser: vi.fn(),
}));
vi.mock("../../lib/service-helpers.js", () => ({
  anonymizeUserInTx: helpers.anonymizeUserInTx,
  purgeStudentDocumentsInTx: helpers.purgeStudentDocumentsInTx,
}));
vi.mock("../../lib/erasure-ledger.js", () => ({
  appendErasure: helpers.appendErasure,
}));
vi.mock("../../lib/push.js", () => ({
  sendPushToUser: helpers.sendPushToUser,
  isPushConfigured: false,
}));
vi.mock("../../lib/logger.js", () => ({
  logger: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  },
}));

import { fakeDb } from "../../test/fake-db.js";
import * as svc from "./retention.service.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-01T10:00:00.000Z");
const S1 = "00000000-0000-4000-8000-000000000001";
const S2 = "00000000-0000-4000-8000-000000000002";

const settings = (over: Record<string, unknown> = {}) => ({
  id: true,
  documentsAfterCaseClosedDays: 90,
  accountDataAfterCaseClosedDays: 180,
  inactivityMonths: 24,
  firstRunAt: new Date(NOW.getTime() - 30 * DAY),
  updatedBy: null,
  updatedAt: NOW,
  ...over,
});

const RE = {
  settingsSelect:
    /^select "id", "documents_after_case_closed_days".*from "retention_settings"/,
  firstRun: /^update "retention_settings" set "first_run_at"/,
  settingsUpdate: /^update "retention_settings" set .*"updated_by"/,
  count: /^select count\(\*\)/,
  pick: /^select "student_profiles"\."user_id" from [\s\S]* order by/,
  lock: /for update/,
  inactivity:
    /^select "student_profiles"\."user_id", "student_profiles"\."inactivity_notified_at"/,
  assignment: /from "consultant_assignments"/,
  upcoming: /case when "student_profiles"\."documents_purged_at"/,
  runs: /from "retention_events" where "retention_events"\."kind"/,
};

const withSettings = (s = settings()) => fakeDb.on(RE.settingsSelect, [s]);
const writesTo = (re: RegExp) => fakeDb.writes.filter((q) => re.test(q.sql));

beforeEach(() => {
  fakeDb.reset();
  vi.clearAllMocks();
  helpers.purgeStudentDocumentsInTx.mockResolvedValue({ queuedKeys: 2 });
  helpers.anonymizeUserInTx.mockResolvedValue({ queuedKeys: 1 });
  helpers.appendErasure.mockResolvedValue(true);
  helpers.sendPushToUser.mockResolvedValue(undefined);
});

describe("settings", () => {
  it("creates the row from the env defaults, then reads it", async () => {
    withSettings();
    expect((await svc.getSettings()).documentsAfterCaseClosedDays).toBe(90);
    const insert = writesTo(/^insert into "retention_settings"/)[0]!;
    expect(insert.sql).toMatch(/on conflict do nothing/);
    expect(insert.params).toEqual([true, 90, 180, 24]);
  });

  it("an unchanged patch writes nothing", async () => {
    withSettings();
    await svc.updateSettings(
      "admin",
      { documentsAfterCaseClosedDays: 90 },
      false,
    );
    expect(writesTo(RE.settingsUpdate)).toHaveLength(0);
  });

  it("a change is saved and logged as an event", async () => {
    withSettings();
    fakeDb.on(RE.settingsUpdate, [
      settings({ documentsAfterCaseClosedDays: 60 }),
    ]);
    const out = await svc.updateSettings(
      "admin",
      { documentsAfterCaseClosedDays: 60 },
      false,
    );
    expect(out.documentsAfterCaseClosedDays).toBe(60);
    const event = writesTo(/^insert into "retention_events"/)[0]!;
    expect(JSON.stringify(event.params)).toContain("settings_changed");
  });

  it("switching a purge off needs confirmDisable", async () => {
    withSettings();
    await expect(
      svc.updateSettings(
        "admin",
        { accountDataAfterCaseClosedDays: null },
        false,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      fakeDb.writes.filter((q) => q.sql.startsWith("update")),
    ).toHaveLength(0);

    fakeDb.on(RE.settingsUpdate, [
      settings({ accountDataAfterCaseClosedDays: null }),
    ]);
    await svc.updateSettings(
      "admin",
      { accountDataAfterCaseClosedDays: null },
      true,
    );
    expect(JSON.stringify(writesTo(/retention_events/)[0]!.params)).toContain(
      "accountDataAfterCaseClosedDays",
    );
  });
});

describe("runRetentionPurge", () => {
  it("a real run purges due students, writes ledger lines and reports", async () => {
    withSettings();
    fakeDb.on(RE.count, [{ n: 1 }]);
    fakeDb.on(RE.pick, [{ userId: S1 }]);
    fakeDb.on(RE.lock, [{ userId: S1 }]);
    const out = await svc.runRetentionPurge({ now: NOW });
    expect(out).toMatchObject({
      dryRun: false,
      accounts: { due: 1, purged: 1 },
      documents: { due: 1, purged: 1, s3KeysQueued: 2 },
    });
    expect(helpers.appendErasure).toHaveBeenCalledWith({
      userId: S1,
      role: "student",
    });
    expect(helpers.appendErasure).toHaveBeenCalledWith({
      userId: S1,
      role: "student",
      action: "purge_documents",
    });
    expect(writesTo(/^insert into "retention_events"/)).toHaveLength(1);
    expect(writesTo(/^delete from "retention_events"/)).toHaveLength(1);
  });

  it("skips a student that stopped being due under the row lock (reopen, hold)", async () => {
    withSettings();
    fakeDb.on(RE.count, [{ n: 1 }]);
    fakeDb.on(RE.pick, [{ userId: S1 }]);
    fakeDb.on(RE.lock, []);
    const out = await svc.runRetentionPurge({ now: NOW });
    expect(out.accounts.purged + out.documents.purged).toBe(0);
    expect(helpers.anonymizeUserInTx).not.toHaveBeenCalled();
    expect(helpers.appendErasure).not.toHaveBeenCalled();
  });

  it("skips an account that was erased in the meantime", async () => {
    withSettings();
    fakeDb.on(RE.count, [{ n: 1 }]);
    fakeDb.on(RE.pick, [{ userId: S1 }]);
    fakeDb.on(RE.lock, [{ userId: S1 }]);
    helpers.anonymizeUserInTx.mockResolvedValue(undefined);
    const out = await svc.runRetentionPurge({ now: NOW });
    expect(out.accounts.purged).toBe(0);
    expect(helpers.appendErasure).not.toHaveBeenCalledWith({
      userId: S1,
      role: "student",
    });
  });

  it("a failing ledger write rolls the purge back and fails the run", async () => {
    withSettings();
    fakeDb.on(RE.count, [{ n: 1 }]);
    fakeDb.on(RE.pick, [{ userId: S1 }]);
    fakeDb.on(RE.lock, [{ userId: S1 }]);
    helpers.appendErasure.mockRejectedValue(new Error("disk"));
    await expect(svc.runRetentionPurge({ now: NOW })).rejects.toThrow("disk");
  });

  it("an explicit dry run counts only and writes nothing", async () => {
    withSettings(settings({ firstRunAt: null }));
    fakeDb.on(RE.count, [{ n: 3 }]);
    const out = await svc.runRetentionPurge({ now: NOW, dryRun: true });
    expect(out).toMatchObject({
      dryRun: true,
      firstRunDryRun: false,
      accounts: { due: 3, purged: 0 },
    });
    expect(
      fakeDb.writes.filter((q) => !q.sql.includes("on conflict do nothing")),
    ).toHaveLength(0);
    expect(helpers.appendErasure).not.toHaveBeenCalled();
  });

  it("the first real run marks the installation and only reports for 7 days", async () => {
    withSettings(settings({ firstRunAt: null }));
    fakeDb.on(RE.firstRun, [settings({ firstRunAt: NOW })]);
    fakeDb.on(RE.count, [{ n: 2 }]);
    const out = await svc.runRetentionPurge({ now: NOW });
    expect(out).toMatchObject({ dryRun: true, firstRunDryRun: true });
    expect(out.accounts.purged).toBe(0);
    expect(writesTo(RE.firstRun)).toHaveLength(1);
    // Reported, but nothing pruned.
    expect(writesTo(/^insert into "retention_events"/)).toHaveLength(1);
    expect(writesTo(/^delete from/)).toHaveLength(0);
  });

  it("a lost race on the first-run mark reads the winner's value", async () => {
    fakeDb.once(RE.settingsSelect, [settings({ firstRunAt: null })]);
    fakeDb.on(RE.firstRun, []);
    fakeDb.on(RE.settingsSelect, [settings({ firstRunAt: NOW })]);
    const out = await svc.runRetentionPurge({ now: NOW });
    expect(out.firstRunDryRun).toBe(true);
  });

  it("switched-off periods are skipped", async () => {
    withSettings(
      settings({
        documentsAfterCaseClosedDays: null,
        accountDataAfterCaseClosedDays: null,
        inactivityMonths: null,
      }),
    );
    const out = await svc.runRetentionPurge({ now: NOW });
    expect(out.accounts.due + out.documents.due).toBe(0);
    expect(fakeDb.find(RE.count)).toHaveLength(0);
    expect(fakeDb.find(RE.inactivity)).toHaveLength(0);
  });

  it("stops between students when aborted", async () => {
    withSettings();
    fakeDb.on(RE.count, [{ n: 2 }]);
    fakeDb.on(RE.pick, [{ userId: S1 }, { userId: S2 }]);
    const controller = new AbortController();
    controller.abort();
    const out = await svc.runRetentionPurge({
      now: NOW,
      signal: controller.signal,
    });
    expect(out.accounts.purged + out.documents.purged).toBe(0);
    expect(fakeDb.find(RE.inactivity)).toHaveLength(0);
  });

  it("an installation with no due rows reports zero counts (count rows missing)", async () => {
    withSettings();
    const out = await svc.runRetentionPurge({ now: NOW });
    expect(out.accounts.due).toBe(0);
  });
});

describe("inactivity rule", () => {
  const row = (over: Record<string, unknown>) => ({
    userId: S1,
    notifiedAt: null,
    lastActivity: new Date("2020-01-01T00:00:00Z"),
    ...over,
  });

  it("notifies the assigned consultant without any name in the payload", async () => {
    fakeDb.on(RE.inactivity, [row({})]);
    fakeDb.on(RE.assignment, [{ consultantId: "c1" }]);
    const out = await svc.runInactivityRule(settings(), {
      now: NOW,
      dryRun: false,
    });
    expect(out).toEqual({ notified: 1, autoClosed: 0, reset: 0 });
    expect(writesTo(/inactivity_notified_at/)).toHaveLength(1);
    const payload = helpers.sendPushToUser.mock.calls[0]![1];
    expect(JSON.stringify(payload)).not.toContain(S1);
  });

  it("marks the student even when nobody is assigned, and survives a push failure", async () => {
    fakeDb.on(RE.inactivity, [row({}), row({ userId: S2 })]);
    fakeDb.once(RE.assignment, []);
    fakeDb.once(RE.assignment, [{ consultantId: "c1" }]);
    helpers.sendPushToUser.mockRejectedValue(new Error("push down"));
    const out = await svc.runInactivityRule(settings(), {
      now: NOW,
      dryRun: false,
    });
    expect(out.notified).toBe(2);
    expect(helpers.sendPushToUser).toHaveBeenCalledTimes(1);
  });

  it("resets when the student acted after the notice", async () => {
    const notifiedAt = new Date(NOW.getTime() - 5 * DAY);
    fakeDb.on(RE.inactivity, [
      row({ notifiedAt, lastActivity: new Date(NOW.getTime() - DAY) }),
    ]);
    const out = await svc.runInactivityRule(settings(), {
      now: NOW,
      dryRun: false,
    });
    expect(out).toEqual({ notified: 0, autoClosed: 0, reset: 1 });
    expect(writesTo(/"inactivity_notified_at" = \$1/)).toHaveLength(1);
  });

  it("waits for 30 days, then auto-closes with no closing user", async () => {
    const recent = new Date(NOW.getTime() - 10 * DAY);
    fakeDb.once(RE.inactivity, [row({ notifiedAt: recent })]);
    const early = await svc.runInactivityRule(settings(), {
      now: NOW,
      dryRun: false,
    });
    expect(early).toEqual({ notified: 0, autoClosed: 0, reset: 0 });

    const old = new Date(NOW.getTime() - 31 * DAY);
    fakeDb.once(RE.inactivity, [row({ notifiedAt: old })]);
    const out = await svc.runInactivityRule(settings(), {
      now: NOW,
      dryRun: false,
    });
    expect(out.autoClosed).toBe(1);
    const update = writesTo(/"case_closed_at" = \$1/)[0]!;
    expect(update.params[1]).toBeNull();
  });

  it("a dry run counts and writes nothing", async () => {
    const old = new Date(NOW.getTime() - 31 * DAY);
    fakeDb.on(RE.inactivity, [
      row({}),
      row({ userId: S2, notifiedAt: old }),
      row({ userId: S1, notifiedAt: old, lastActivity: NOW }),
    ]);
    const out = await svc.runInactivityRule(settings(), {
      now: NOW,
      dryRun: true,
    });
    expect(out).toEqual({ notified: 1, autoClosed: 1, reset: 1 });
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("is off when the setting is null", async () => {
    const out = await svc.runInactivityRule(
      settings({ inactivityMonths: null }),
      {
        now: NOW,
        dryRun: false,
      },
    );
    expect(out).toEqual({ notified: 0, autoClosed: 0, reset: 0 });
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("admin views", () => {
  it("listUpcoming maps the dates", async () => {
    withSettings();
    fakeDb.on(RE.upcoming, [
      {
        studentId: S1,
        firstName: "A",
        lastName: "B",
        documentsPurgeAt: "2026-06-03T00:00:00.000Z",
        accountDataPurgeAt: null,
      },
      {
        studentId: S2,
        firstName: "C",
        lastName: "D",
        documentsPurgeAt: null,
        accountDataPurgeAt: "2026-06-05T00:00:00.000Z",
      },
    ]);
    const out = await svc.listUpcoming(NOW);
    expect(out[0]!.documentsPurgeAt).toEqual(
      new Date("2026-06-03T00:00:00.000Z"),
    );
    expect(out[0]!.accountDataPurgeAt).toBeNull();
    expect(out[1]!.accountDataPurgeAt).toEqual(
      new Date("2026-06-05T00:00:00.000Z"),
    );
  });

  it("listUpcoming works with a purge switched off and given settings", async () => {
    await svc.listUpcoming(
      NOW,
      settings({ documentsAfterCaseClosedDays: null }),
    );
    await svc.listUpcoming(
      NOW,
      settings({ accountDataAfterCaseClosedDays: null }),
    );
    expect(fakeDb.find(RE.upcoming)).toHaveLength(2);
  });

  it("listRecentRuns reads the run events", async () => {
    fakeDb.on(RE.runs, [{ id: "e1", at: NOW, payload: {} }]);
    expect(await svc.listRecentRuns()).toHaveLength(1);
  });
});
