import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import express from "express";
import { createEventStreamRouter } from "../src/routes/events.js";
import { requestIdMiddleware } from "../src/middleware/request-id.js";

const userId = "7a0d9f5b-6b2e-4b1c-8e63-9e3d5e7a1001";
const CLIENT_COUNT = 24;
const INITIAL_EVENT_COUNT = 3;
const HEARTBEATS_TO_OBSERVE = 4;
const HEARTBEAT_INTERVAL_MS = 250;
const LATENCY_BUDGET_MS = 2_000;

interface TestEvent {
  id: string;
  eventType: string;
  schemaVersion: number;
  occurredAt: Date;
  payloadSafe: { status: string; amount_idr: string };
}

interface ClientConnection {
  lastEventId: string;
  firstEventLatencyMs: number;
}

function eventId(sequence: number): string {
  return `00000000-0000-0000-0000-${sequence.toString(16).padStart(12, "0")}`;
}

function createEvents(count: number, startAt: Date): TestEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    id: eventId(index + 1),
    eventType: "usage.request.settled",
    schemaVersion: 1,
    occurredAt: new Date(startAt.getTime() + index),
    payloadSafe: { status: "settled", amount_idr: "0" },
  }));
}

async function startEventServer(
  database: unknown,
): Promise<{ server: Server; url: string }> {
  const app = express();
  app.use(requestIdMiddleware);
  app.use((req, _res, next) => {
    Object.assign(req, {
      auth: {
        userId,
        email: "sse-soak@example.test",
        role: "user",
        status: "active",
      },
    });
    next();
  });
  app.use("/api/v1", createEventStreamRouter({
    database: database as never,
    replayWindowSeconds: 3_600,
    pollIntervalMs: 50,
    heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  }));

  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("SSE test server failed to bind.");
  }
  return { server, url: `http://127.0.0.1:${address.port}/api/v1/events` };
}

async function stop(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    // A test client that fails mid-assertion must not leave an SSE socket open
    // and stall the entire API test process.
    server.closeAllConnections();
  });
}

async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for an SSE frame.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createFrameReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): (timeoutMs?: number) => Promise<string> {
  const decoder = new TextDecoder();
  const frames: string[] = [];
  let pending = "";

  return async (timeoutMs = 2_000) => {
    while (frames.length === 0) {
      const result = await readWithTimeout(reader, timeoutMs);
      if (result.done) throw new Error("SSE stream ended before the expected frame arrived.");
      pending += decoder.decode(result.value, { stream: true });
      let boundary = pending.indexOf("\n\n");
      while (boundary >= 0) {
        frames.push(pending.slice(0, boundary));
        pending = pending.slice(boundary + 2);
        boundary = pending.indexOf("\n\n");
      }
    }
    return frames.shift()!;
  };
}

async function readEventFrames(
  nextFrame: (timeoutMs?: number) => Promise<string>,
  count: number,
): Promise<string[]> {
  const result: string[] = [];
  const deadline = Date.now() + 2_000;
  while (result.length < count) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error("Timed out waiting for the expected SSE event frames.");
    const frame = await nextFrame(remainingMs);
    if (frame.split(/\r?\n/).some((line) => line.startsWith("event: "))) result.push(frame);
  }
  return result;
}
async function readHeartbeats(
  nextFrame: (timeoutMs?: number) => Promise<string>,
  count: number,
): Promise<void> {
  let received = 0;
  while (received < count) {
    const frame = await nextFrame(2_000);
    if (frame.startsWith(": heartbeat ")) received += 1;
  }
}

function eventData(frame: string): { id: string } {
  const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
  assert.ok(dataLine, "SSE event must contain a data frame.");
  return JSON.parse(dataLine.slice(6)) as { id: string };
}

function cursorId(frame: string): string {
  const idLine = frame.split("\n").find((line) => line.startsWith("id: "));
  assert.ok(idLine, "SSE event must contain a replay cursor.");
  return idLine.slice(4);
}

function percentile95(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1]!;
}

test("SSE sustains concurrent clients, emits heartbeats, and replays only events after reconnect", {
  timeout: 15_000,
}, async () => {
  const events = createEvents(INITIAL_EVENT_COUNT, new Date(Date.now() - 5_000));
  let activeQueries = 0;
  let peakConcurrentQueries = 0;

  const database = {
    outboxEvent: {
      findMany: async (value: unknown) => {
        activeQueries += 1;
        peakConcurrentQueries = Math.max(peakConcurrentQueries, activeQueries);
        try {
          // Keep the query asynchronous so concurrent HTTP clients exercise the
          // route's polling guard and do not collapse into a single synchronous read.
          await new Promise((resolve) => setTimeout(resolve, 5));
          const args = value as {
            where: {
              AND: [
                unknown,
                {
                  OR: [
                    { occurredAt: { gt: Date } },
                    { occurredAt: Date; id: { gt: string } },
                  ];
                },
              ];
            };
            take: number;
          };
          const timeLowerBound = args.where.AND[1].OR[0].occurredAt.gt;
          const tieBreaker = args.where.AND[1].OR[1];
          return events
            .filter((event) =>
              event.occurredAt.getTime() > timeLowerBound.getTime() ||
              (event.occurredAt.getTime() === tieBreaker.occurredAt.getTime() && event.id > tieBreaker.id.gt),
            )
            .sort((left, right) =>
              left.occurredAt.getTime() - right.occurredAt.getTime() || left.id.localeCompare(right.id),
            )
            .slice(0, args.take);
        } finally {
          activeQueries -= 1;
        }
      },
      findFirst: async () => {
        const newest = [...events].sort((left, right) =>
          right.occurredAt.getTime() - left.occurredAt.getTime() || right.id.localeCompare(left.id),
        )[0];
        return newest ? { id: newest.id, occurredAt: newest.occurredAt } : null;
      },
    },
  };

  const { server, url } = await startEventServer(database);
  try {
    const clients = await Promise.all(Array.from({ length: CLIENT_COUNT }, async (): Promise<ClientConnection> => {
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const startedAt = Date.now();
        const response = await fetch(url, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
        assert.ok(response.body, "SSE response must expose a readable body.");
        reader = response.body.getReader();
        const nextFrame = createFrameReader(reader);
        const [firstFrame] = await readEventFrames(nextFrame, 1);
        const firstEventLatencyMs = Date.now() - startedAt;
        const remainingFrames = await readEventFrames(nextFrame, INITIAL_EVENT_COUNT - 1);
        const initialFrames = [firstFrame!, ...remainingFrames];
        assert.deepEqual(initialFrames.map((frame) => eventData(frame).id), events.map((event) => event.id));
        await readHeartbeats(nextFrame, HEARTBEATS_TO_OBSERVE);

        return {
          lastEventId: cursorId(initialFrames[initialFrames.length - 1]!),
          firstEventLatencyMs,
        };
      } finally {
        controller.abort();
        if (reader) void reader.cancel().catch(() => {});
      }
    }));

    assert.ok(peakConcurrentQueries > 1, "Concurrent clients should overlap outbox reads.");
    const initialP95 = percentile95(clients.map((client) => client.firstEventLatencyMs));
    assert.ok(
      initialP95 < LATENCY_BUDGET_MS,
      `Initial SSE event p95 was ${initialP95}ms; expected less than ${LATENCY_BUDGET_MS}ms.`,
    );

    const reconnectEvent: TestEvent = {
      id: eventId(INITIAL_EVENT_COUNT + 1),
      eventType: "wallet.balance.updated",
      schemaVersion: 1,
      occurredAt: new Date(Date.now()),
      payloadSafe: { status: "updated", amount_idr: "125000" },
    };
    events.push(reconnectEvent);

    const reconnectLatencies = await Promise.all(clients.map(async (client) => {
      const controller = new AbortController();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const startedAt = Date.now();
        const response = await fetch(url, {
          headers: { "last-event-id": client.lastEventId },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        assert.equal(response.status, 200);
        assert.ok(response.body);
        reader = response.body.getReader();
        const nextFrame = createFrameReader(reader);
        const [frame] = await readEventFrames(nextFrame, 1);
        assert.equal(eventData(frame!).id, reconnectEvent.id);
        return Date.now() - startedAt;
      } finally {
        controller.abort();
        if (reader) await reader.cancel().catch(() => {});
      }
    }));

    const reconnectP95 = percentile95(reconnectLatencies);
    assert.ok(
      reconnectP95 < LATENCY_BUDGET_MS,
      `Reconnect event p95 was ${reconnectP95}ms; expected less than ${LATENCY_BUDGET_MS}ms.`,
    );
  } finally {
    await stop(server);
  }
});
