// The 503 the API sends while the firm's bucket cannot be used (AKK-810 A4).
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.middleware.js";
import { storageUnavailable } from "./storage-errors.js";

describe("STORAGE_UNAVAILABLE response", () => {
  it("is a 503 with a code and a generic message", async () => {
    const app = express();
    app.get("/", () => {
      throw storageUnavailable();
    });
    app.use(errorHandler);

    const res = await request(app).get("/");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: "Document storage is temporarily unavailable. Please try again later.",
      code: "STORAGE_UNAVAILABLE",
    });
  });
});
