// One listening HTTP server per spec file. `request(app)` makes supertest
// listen and close an ephemeral server for every single request, which under
// a loaded parallel run occasionally surfaces as `read ECONNRESET`.
import { createServer, type Server } from "node:http";
import type { Express } from "express";
import { afterAll } from "vitest";

export const listen = (app: Express): Server => {
  const server = createServer(app).listen(0);
  afterAll(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
      }),
  );
  return server;
};
