import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { createDatabaseClient } from "@azalea-router/database";
import { AuthRateLimiter } from "../src/auth/auth-rate-limiter.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL auth rate limiter atomically caps concurrent attempts and stores only a keyed identity digest", {
  skip: !databaseUrl,
  timeout: 15_000,
}, async () => {
  const database = createDatabaseClient(databaseUrl!);
  await database.$connect();

  const hashKey = `${randomUUID()}${randomUUID()}`;
  const scope = "login";
  const identity = `auth-rate-limit-${randomUUID()}@example.test`;
  const windowSeconds = 60;
  const maximumHits = 3;
  let now = Date.now();
  const limiter = new AuthRateLimiter(database, {
    hashKey,
    windowSeconds,
    maximumHits,
    now: () => now,
  });
  const windowStart = new Date(Math.floor(now / (windowSeconds * 1000)) * windowSeconds * 1000);
  const bucketHash = createHmac("sha256", hashKey)
    .update(`${scope.toLowerCase()}: ${identity.toLowerCase()}`)
    .digest("hex");

  try {
    const concurrentAttempts = await Promise.allSettled(
      Array.from({ length: 12 }, () => limiter.consume(scope, identity)),
    );
    assert.equal(concurrentAttempts.filter((attempt) => attempt.status === "fulfilled").length, maximumHits);
    const rejected = concurrentAttempts.filter((attempt) => attempt.status === "rejected");
    assert.equal(rejected.length, 9);
    for (const attempt of rejected) {
      assert.match(String((attempt as PromiseRejectedResult).reason), /Too many authentication attempts/);
    }

    const firstWindow = await database.authRateLimit.findUnique({
      where: { bucketHash_windowStart: { bucketHash, windowStart } },
    });
    assert.ok(firstWindow);
    assert.equal(firstWindow.hitCount, 12);
    assert.equal(JSON.stringify(firstWindow).includes(identity), false);

    now = windowStart.getTime() + windowSeconds * 1000;
    const nextWindowStart = new Date(now);
    const nextWindowAttempts = await Promise.allSettled(
      Array.from({ length: 4 }, () => limiter.consume(scope, identity)),
    );
    assert.equal(nextWindowAttempts.filter((attempt) => attempt.status === "fulfilled").length, maximumHits);
    assert.equal(nextWindowAttempts.filter((attempt) => attempt.status === "rejected").length, 1);

    const secondWindow = await database.authRateLimit.findUnique({
      where: { bucketHash_windowStart: { bucketHash, windowStart: nextWindowStart } },
    });
    assert.ok(secondWindow);
    assert.equal(secondWindow.hitCount, 4);
  } finally {
    await database.authRateLimit.deleteMany({ where: { bucketHash } });
    await database.$disconnect();
  }
});
