import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import test from "node:test";
import express from "express";
import { createDatabaseClient } from "@azalea-router/database";
import { createEventStreamRouter } from "../src/routes/events.js";
import { requestIdMiddleware } from "../src/middleware/request-id.js";

const databaseUrl = process.env.DATABASE_URL;

type EventFrame = {
  id?: string;
  type: string;
  payload?: Record<string, unknown>;
  reason?: string;
  occurred_at?: string;
};

function encodeCursor(occurredAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({
    occurred_at: occurredAt.toISOString(),
    id,
  })).toString("base64url");
}

function createFrameReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  const frames: string[] = [];
  let pending = "";

  return async (timeoutMs = 2_000): Promise<string> => {
    while (frames.length === 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for an SSE frame.`)), timeoutMs);
          }),
        ]);
        if (result.done) throw new Error("SSE stream ended before the expected frame arrived.");
        pending += decoder.decode(result.value, { stream: true });
        let boundary = pending.indexOf("\n\n");
        while (boundary >= 0) {
          frames.push(pending.slice(0, boundary));
          pending = pending.slice(boundary + 2);
          boundary = pending.indexOf("\n\n");
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return frames.shift()!;
  };
}

async function readEvent(
  nextFrame: (timeoutMs?: number) => Promise<string>,
  timeoutMs = 2_000,
): Promise<{ frame: string; event: EventFrame; cursor: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frame = await nextFrame(Math.max(1, deadline - Date.now()));
    const eventLine = frame.split(/\r?\n/).find((line) => line.startsWith("event: "));
    if (!eventLine) continue;
    const dataLine = frame.split(/\r?\n/).find((line) => line.startsWith("data: "));
    const idLine = frame.split(/\r?\n/).find((line) => line.startsWith("id: "));
    assert.ok(dataLine, "SSE event must include a data frame.");
    assert.ok(idLine, "SSE event must include an opaque replay cursor.");
    const parsed = JSON.parse(dataLine.slice(6)) as EventFrame;
    return { frame, event: parsed, cursor: idLine.slice(4) };
  }
  throw new Error("Timed out waiting for an SSE event.");
}

async function startServer(
  database: ReturnType<typeof createDatabaseClient>,
  userId: string,
  options: { replayWindowSeconds?: number } = {},
): Promise<{ server: Server; url: string }> {
  const app = express();
  app.use(requestIdMiddleware);
  app.use((req, _res, next) => {
    Object.assign(req, {
      auth: {
        userId,
        email: "sse-postgres@example.test",
        role: "user",
        status: "active",
      },
    });
    next();
  });
  app.use("/api/v1", createEventStreamRouter({
    database,
    pollIntervalMs: 25,
    heartbeatIntervalMs: 1_000,
    ...options,
  }));

  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("SSE test server failed to bind.");
  return { server, url: `http://127.0.0.1:${address.port}/api/v1/events` };
}

async function stopServer(server: Server): Promise<void> {
  const closed = new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  server.closeAllConnections();
  await closed;
}

async function createUser(database: ReturnType<typeof createDatabaseClient>, suffix: string) {
  return database.user.create({
    data: {
      authSubjectId: suffix,
      emailNormalized: `sse-postgres-${suffix}@example.test`,
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
      profile: {
        create: {
          displayName: "SSE PostgreSQL integration",
          locale: "id-ID",
          timezone: "Asia/Jakarta",
        },
      },
      preferences: { create: {} },
    },
  });
}

async function createOutboxEvent(
  database: ReturnType<typeof createDatabaseClient>,
  input: {
    id: string;
    userId: string;
    suffix: string;
    occurredAt: Date;
  },
): Promise<void> {
  const now = new Date();
  await database.outboxEvent.create({
    data: {
      id: input.id,
      userId: input.userId,
      aggregateType: "usage_request",
      aggregateId: `sse-${input.suffix}`,
      eventType: "usage.request.settled",
      schemaVersion: 1,
      idempotencyKey: `sse-postgres-${input.suffix}`,
      payloadSafe: { status: "settled", amount_idr: "125000" },
      occurredAt: input.occurredAt,
      availableAt: now,
      publishedAt: now,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    },
  });
}

async function cleanup(
  database: ReturnType<typeof createDatabaseClient>,
  eventIds: string[],
  userIds: string[],
): Promise<void> {
  // The database enforces replay retention even in tests. Expire only these
  // synthetic fixtures first, then remove them so local DATABASE_URL runs stay tidy.
  await database.outboxEvent.updateMany({
    where: { id: { in: eventIds } },
    data: { expiresAt: new Date(Date.now() - 1_000) },
  });
  await database.outboxEvent.deleteMany({ where: { id: { in: eventIds } } });
  await database.userProfile.deleteMany({ where: { userId: { in: userIds } } });
  await database.userPreference.deleteMany({ where: { userId: { in: userIds } } });
  await database.user.deleteMany({ where: { id: { in: userIds } } });
}

test("PostgreSQL SSE replay is user-scoped, ordered, resumable and recovers expired cursors", {
  skip: !databaseUrl,
  timeout: 20_000,
}, async () => {
  const database = createDatabaseClient(databaseUrl!);
  await database.$connect();
  const suffix = randomUUID();
  const user = await createUser(database, `${suffix}-a`);
  const otherUser = await createUser(database, `${suffix}-b`);
  const uuidPrefix = randomUUID().split("-").slice(0, 4).join("-");
  const eventIds = [1, 2, 3].map((sequence) => `${uuidPrefix}-${sequence.toString(16).padStart(12, "0")}`);
  const sharedTime = new Date(Date.now() - 2_000);
  let server: Server | undefined;

  try {
    await createOutboxEvent(database, {
      id: eventIds[0]!,
      userId: user.id,
      suffix: `${suffix}-a1`,
      occurredAt: sharedTime,
    });
    await createOutboxEvent(database, {
      id: eventIds[1]!,
      userId: user.id,
      suffix: `${suffix}-a2`,
      occurredAt: sharedTime,
    });
    await createOutboxEvent(database, {
      id: eventIds[2]!,
      userId: otherUser.id,
      suffix: `${suffix}-b1`,
      occurredAt: sharedTime,
    });

    const firstServer = await startServer(database, user.id);
    server = firstServer.server;
    const firstController = new AbortController();
    const firstResponse = await fetch(firstServer.url, {
      headers: { "last-event-id": encodeCursor(sharedTime, eventIds[0]!) },
      signal: firstController.signal,
    });
    assert.equal(firstResponse.status, 200);
    assert.ok(firstResponse.body);
    const firstReader = firstResponse.body.getReader();
    const firstFrames = createFrameReader(firstReader);
    const firstEvent = await readEvent(firstFrames);
    assert.equal(firstEvent.event.id, eventIds[1]);
    assert.equal(firstEvent.event.type, "usage.request.settled");
    assert.deepEqual(firstEvent.event.payload, { status: "settled", amount_idr: "125000" });
    await assert.rejects(readEvent(firstFrames, 150), /Timed out after \\d+ms waiting for an SSE frame/);
    await firstReader.cancel().catch(() => {});
    firstController.abort();

    const nextTime = new Date(Date.now());
    const nextId = randomUUID();
    eventIds.push(nextId);
    await createOutboxEvent(database, {
      id: nextId,
      userId: user.id,
      suffix: `${suffix}-a3`,
      occurredAt: nextTime,
    });

    const reconnectController = new AbortController();
    const reconnectResponse = await fetch(firstServer.url, {
      headers: { "last-event-id": firstEvent.cursor },
      signal: reconnectController.signal,
    });
    assert.equal(reconnectResponse.status, 200);
    assert.ok(reconnectResponse.body);
    const reconnectReader = reconnectResponse.body.getReader();
    const replayed = await readEvent(createFrameReader(reconnectReader));
    assert.equal(replayed.event.id, nextId);
    await reconnectReader.cancel().catch(() => {});
    reconnectController.abort();

    await stopServer(firstServer.server);
    server = undefined;

    const recoveryServer = await startServer(database, user.id, { replayWindowSeconds: 10 });
    server = recoveryServer.server;
    const expiredController = new AbortController();
    const expiredResponse = await fetch(recoveryServer.url, {
      headers: {
        "last-event-id": encodeCursor(new Date(Date.now() - 60_000), randomUUID()),
      },
      signal: expiredController.signal,
    });
    assert.equal(expiredResponse.status, 200);
    assert.ok(expiredResponse.body);
    const expiredReader = expiredResponse.body.getReader();
    const recovery = await readEvent(createFrameReader(expiredReader));
    assert.equal(recovery.event.type, "snapshot.required");
    assert.equal(recovery.event.reason, "cursor_expired");
    assert.equal(recovery.event.occurred_at, nextTime.toISOString());
    await expiredReader.cancel().catch(() => {});
    expiredController.abort();
  } finally {
    if (server) await stopServer(server);
    await cleanup(database, eventIds, [user.id, otherUser.id]);
    await database.$disconnect();
  }
});

test("two independent Express instances observe the same committed PostgreSQL outbox event", {
  skip: !databaseUrl,
  timeout: 15_000,
}, async () => {
  const database = createDatabaseClient(databaseUrl!);
  await database.$connect();
  const suffix = randomUUID();
  const user = await createUser(database, suffix);
  const eventId = randomUUID();
  const eventIds = [eventId];
  const servers: Server[] = [];
  const controllers: AbortController[] = [];
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

  try {
    const first = await startServer(database, user.id);
    servers.push(first.server);
    const second = await startServer(database, user.id);
    servers.push(second.server);

    const [firstResponse, secondResponse] = await Promise.all([
      fetch(first.url, { signal: (controllers[0] = new AbortController()).signal }),
      fetch(second.url, { signal: (controllers[1] = new AbortController()).signal }),
    ]);
    assert.equal(firstResponse.status, 200);
    assert.equal(secondResponse.status, 200);
    assert.ok(firstResponse.body && secondResponse.body);
    readers.push(firstResponse.body.getReader(), secondResponse.body.getReader());

    await createOutboxEvent(database, {
      id: eventId,
      userId: user.id,
      suffix,
      occurredAt: new Date(Date.now()),
    });

    const [firstEvent, secondEvent] = await Promise.all([
      readEvent(createFrameReader(readers[0]!)),
      readEvent(createFrameReader(readers[1]!)),
    ]);
    assert.equal(firstEvent.event.id, eventId);
    assert.equal(secondEvent.event.id, eventId);
    assert.equal(firstEvent.event.id, secondEvent.event.id);
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.all(readers.map((reader) => reader.cancel().catch(() => {})));
    await Promise.all(servers.map(stopServer));
    await cleanup(database, eventIds, [user.id]);
    await database.$disconnect();
  }
});
