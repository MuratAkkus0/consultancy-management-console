// In-memory stand-in for the drizzle database used by unit tests.
//
// It is a real drizzle instance (same schema, same casing as src/db/db.ts), so
// every query a service builds is compiled to the SQL Postgres would receive.
// Execution never reaches a driver: each prepared query is recorded and
// answered from canned results. Tests can therefore assert on the generated
// SQL and its bound params — e.g. that a student id or consultant id really
// ends up in the WHERE clause — without a database.
//
// Usage in a spec (vi.mock factories are hoisted, so import lazily):
//
//   vi.mock("../../db/db.js", async () =>
//     (await import("../../test/fake-db.js")).fakeDbModule());
//   import { fakeDb } from "../../test/fake-db.js";
//
//   fakeDb.queue(row);               // next query resolves to `row`
//   fakeDb.on(/from "documents"/, [row]); // every matching query
//   fakeDb.queries                   // [{ sql, params, kind }]
import { drizzle } from "drizzle-orm/node-postgres";
import { NodePgPreparedQuery } from "drizzle-orm/node-postgres/session";
import { fillPlaceholders } from "drizzle-orm/sql/sql";
import * as schema from "../db/schema/index.js";

export type QueryKind = "relational" | "select" | "raw";

export interface RecordedQuery {
  sql: string;
  params: unknown[];
  kind: QueryKind;
}

// A value, an Error to throw, or a function computing either from the query.
type Result = unknown;

interface Rule {
  match: (q: RecordedQuery) => boolean;
  result: Result;
  once: boolean;
}

const TX_CONTROL = /^(begin|commit|rollback)\b/i;

class FakeDb {
  queries: RecordedQuery[] = [];
  private pending: Result[] = [];
  private rules: Rule[] = [];

  /** Resolve the next queries, in order, with these results. */
  queue(...results: Result[]) {
    this.pending.push(...results);
    return this;
  }

  /** Resolve every query whose SQL matches with this result (until reset). */
  on(match: RegExp | ((q: RecordedQuery) => boolean), result: Result) {
    this.rules.push({
      match: typeof match === "function" ? match : (q) => match.test(q.sql),
      result,
      once: false,
    });
    return this;
  }

  /** Like `on`, but only for the first matching query. */
  once(match: RegExp | ((q: RecordedQuery) => boolean), result: Result) {
    this.on(match, result);
    this.rules[this.rules.length - 1]!.once = true;
    return this;
  }

  reset() {
    this.queries = [];
    this.pending = [];
    this.rules = [];
  }

  /** Queries whose SQL matches, in execution order. */
  find(match: RegExp) {
    return this.queries.filter((q) => match.test(q.sql));
  }

  /** Statements that write (insert/update/delete). */
  get writes() {
    return this.queries.filter((q) => /^(insert|update|delete)\b/i.test(q.sql));
  }

  /** @internal */
  answer(q: RecordedQuery, fallback: () => unknown) {
    if (TX_CONTROL.test(q.sql)) {
      return { rows: [], rowCount: 0 };
    }
    this.queries.push(q);

    let result: Result;
    const ruleIndex = this.rules.findIndex((r) => r.match(q));
    if (ruleIndex >= 0) {
      const rule = this.rules[ruleIndex]!;
      if (rule.once) this.rules.splice(ruleIndex, 1);
      result = rule.result;
    } else if (this.pending.length) {
      result = this.pending.shift();
    } else {
      return fallback();
    }

    if (typeof result === "function") {
      result = (result as (q: RecordedQuery) => unknown)(q);
    }
    if (result instanceof Error) {
      throw result;
    }
    // `db.$count` reads rows[0].count; allow queueing a plain number.
    if (q.kind === "raw" && typeof result === "number") {
      return { rows: [{ count: result }], rowCount: 1 };
    }
    // Raw statements (no returning) resolve to a pg QueryResult.
    if (q.kind === "raw" && Array.isArray(result)) {
      return { rows: result, rowCount: result.length };
    }
    return result;
  }
}

export const fakeDb = new FakeDb();

// Prepared queries are answered by the fake instead of a driver. The real
// pg client is never touched: the instance below has no connection at all.
const proto = NodePgPreparedQuery.prototype as unknown as {
  execute: (placeholders?: Record<string, unknown>) => Promise<unknown>;
  all: (placeholders?: Record<string, unknown>) => Promise<unknown>;
};
interface Prepared {
  queryString: string;
  params: unknown[];
  fields?: unknown;
  customResultMapper?: (rows: unknown[]) => unknown;
}

proto.execute = function (this: Prepared, placeholders = {}) {
  const kind: QueryKind = this.customResultMapper
    ? "relational"
    : this.fields
      ? "select"
      : "raw";
  const q = {
    sql: this.queryString,
    params: fillPlaceholders(this.params, placeholders),
    kind,
  };
  // Async like the real driver: errors surface as rejections.
  return Promise.resolve().then(() =>
    fakeDb.answer(q, () => {
      if (this.customResultMapper) {
        // findFirst -> undefined, findMany -> []
        return this.customResultMapper([]);
      }
      if (this.fields) return [];
      // `db.$count` reads rows[0].count from a raw result.
      return /count\(\*\)/i.test(q.sql)
        ? { rows: [{ count: 0 }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }),
  );
};
proto.all = proto.execute;

const unreachable = () => {
  throw new Error("fake-db: the driver must never be reached in unit tests");
};

export const db = drizzle({
  client: { query: unreachable, connect: unreachable } as never,
  schema,
  casing: "snake_case",
});

/** Module shape of src/db/db.ts, for vi.mock factories. */
export const fakeDbModule = () => ({
  db,
  closeDb: () => Promise.resolve(),
});
