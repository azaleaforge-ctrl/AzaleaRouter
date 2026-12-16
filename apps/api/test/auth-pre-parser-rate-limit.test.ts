import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import express from "express";
import { createApp } from "../src/app.js";
import { createAuthPreParserRateLimitMiddleware } from "../src/auth/auth-rate-limiter.js";
import { HttpError } from "../src/lib/http-error.js";
import { errorHandler } from "../src/middleware/error-handler.js";
import { requestIdMiddleware } from "../src/middleware/request-id.js";
import { createAuthRouter } from "../src/routes/auth.js";

const allowedOrigin = "https://web.example.test";

async function startServer(app: ReturnType<typeof createApp>): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server failed to bind.");
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

test("public auth IP limit rejects malformed JSON before express.json parses the body", async () => {
  const calls: Array<{ scope: string; maximumHits: number | undefined }> = [];
  const rateLimiter = {
    consume: async (scope: string, _identity: string, maximumHits?: number) => {
      calls.push({ scope, maximumHits });
      throw new HttpError(429, "AUTH_RATE_LIMITED", "Too many authentication attempts. Try again later.");
    },
  };

  const { server, baseUrl } = await startServer(createApp({ authRateLimiter: rateLimiter as never }));
  try {
    const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: '{"email":',
    });

    assert.equal(response.status, 429);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "AUTH_RATE_LIMITED");
    assert.deepEqual(calls.map(({ scope, maximumHits }) => ({ scope, maximumHits })), [
      { scope: "auth:ip", maximumHits: 60 },
    ]);
  } finally {
    await stopServer(server);
  }
});

test("pre-parser middleware and auth router consume the shared IP bucket only once", async () => {
  const calls: Array<{ scope: string; maximumHits: number | undefined }> = [];
  const rateLimiter = {
    consume: async (scope: string, _identity: string, maximumHits?: number) => {
      calls.push({ scope, maximumHits });
    },
  };
  const authRouter = createAuthRouter({
    database: {} as never,
    provider: {
      signIn: async () => {
        throw new Error("Provider must not run after the Turnstile test rejection.");
      },
    } as never,
    sessions: { csrfCookieName: "azlr_csrf" } as never,
    turnstile: {
      verify: async () => {
        throw new HttpError(400, "TURNSTILE_TEST_REJECTED", "Test rejection.");
      },
    } as never,
    rateLimiter: rateLimiter as never,
    termsVersion: "terms-test-v1",
    privacyVersion: "privacy-test-v1",
    allowedOrigins: [allowedOrigin],
  });

  const app = express();
  app.use(requestIdMiddleware);
  app.use(createAuthPreParserRateLimitMiddleware(rateLimiter as never));
  app.use(express.json());
  app.use("/api/v1", authRouter);
  app.use(errorHandler);
  const { server, baseUrl } = await startServer(app as ReturnType<typeof createApp>);

  try {
    const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: {
        origin: allowedOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "login@example.test",
        password: "test-password",
        turnstile_token: "turnstile-test-token",
      }),
    });

    assert.equal(response.status, 400);
    assert.deepEqual(calls.map(({ scope, maximumHits }) => ({ scope, maximumHits })), [
      { scope: "auth:ip", maximumHits: 60 },
      { scope: "login:email", maximumHits: 10 },
    ]);
  } finally {
    await stopServer(server);
  }
});

test("pre-parser rate limit covers Express case-insensitive and trailing-slash auth paths", async () => {
  const calls: Array<{ scope: string; maximumHits: number | undefined }> = [];
  const rateLimiter = {
    consume: async (scope: string, _identity: string, maximumHits?: number) => {
      calls.push({ scope, maximumHits });
      throw new HttpError(429, "AUTH_RATE_LIMITED", "Too many authentication attempts. Try again later.");
    },
  };

  const { server, baseUrl } = await startServer(createApp({ authRateLimiter: rateLimiter as never }));
  try {
    for (const path of ["/API/V1/AUTH/LOGIN/", "/api/v1/auth/login/"]) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"email":',
      });
      assert.equal(response.status, 429, `expected pre-parser rejection for ${path}`);
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, "AUTH_RATE_LIMITED");
    }

    assert.deepEqual(calls.map(({ scope, maximumHits }) => ({ scope, maximumHits })), [
      { scope: "auth:ip", maximumHits: 60 },
      { scope: "auth:ip", maximumHits: 60 },
    ]);
  } finally {
    await stopServer(server);
  }
});
