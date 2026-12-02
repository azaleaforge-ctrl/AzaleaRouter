import { createServer } from "node:http";
import { createDatabaseClient } from "@azalea-router/database";
import { LocalSandboxPaymentAdapter, PaymentService, UsageService, WalletService } from "@azalea-router/billing";
import { ApiKeyService } from "./auth/api-key-service.js";
import { AuthRateLimiter } from "./auth/auth-rate-limiter.js";
import { AuthSessionService } from "./auth/session-service.js";
import { SupabaseAuthClient } from "./auth/supabase-auth-client.js";
import { TurnstileVerifier } from "./auth/turnstile-verifier.js";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { OpenRouterProviderAdapter } from "./gateway/openrouter-adapter.js";
import { logger } from "./lib/logger.js";
import { createApiKeyRouter } from "./routes/api-keys.js";
import { createAuthRouter } from "./routes/auth.js";
import { createBillingRouter } from "./routes/billing.js";
import { createGatewayRouter } from "./routes/gateway.js";
import { createUsageRouter } from "./routes/usage.js";
import { createEventStreamRouter } from "./routes/events.js";
import { createConversationRouter } from "./routes/conversations.js";
import { createFileRouter } from "./routes/files.js";
import { createNotificationRouter } from "./routes/notifications.js";
import { createSupportRouter } from "./routes/support.js";
import { createContentRouter } from "./routes/content.js";
import { createAdminRouter } from "./routes/admin.js";
import { createBullMqQueueMetricsReader } from "./operations/queue-metrics.js";
import { LocalPrivateObjectStorage } from "./storage/private-object-storage.js";
import { UnavailableFileScanner } from "./storage/file-scanner.js";
import { FileService } from "./storage/file-service.js";

async function start(): Promise<void> {
  const database = env.DATABASE_URL ? createDatabaseClient(env.DATABASE_URL) : undefined;
  if (database) await database.$connect();
  const queueMetrics = env.REDIS_URL
    ? createBullMqQueueMetricsReader(env.REDIS_URL, env.WORKER_QUEUE_NAME)
    : undefined;

  let auth: {
    router: ReturnType<typeof createAuthRouter>;
    sessionVerifier: AuthSessionService;
    rateLimiter: AuthRateLimiter;
  } | undefined;

  if (env.AUTH_PROVIDER === "supabase") {
    if (!database) throw new Error("Database is required when AUTH_PROVIDER=supabase.");
    const provider = new SupabaseAuthClient({
      url: env.SUPABASE_URL!,
      anonKey: env.SUPABASE_ANON_KEY!,
    });
    const sessions = new AuthSessionService(database, provider, {
      encryptionKey: env.AUTH_TOKEN_ENCRYPTION_KEY!,
      encryptionKeyVersion: env.AUTH_TOKEN_ENCRYPTION_KEY_VERSION,
      secureCookies: env.AUTH_COOKIE_SECURE,
      maximumAgeSeconds: env.AUTH_SESSION_MAX_AGE_SECONDS,
    });
    const turnstile = new TurnstileVerifier(database, {
      secretKey: env.TURNSTILE_SECRET_KEY!,
      expectedHostname: env.TURNSTILE_EXPECTED_HOSTNAME!,
    });
    const rateLimiter = new AuthRateLimiter(database, {
      hashKey: env.AUTH_RATE_LIMIT_HASH_KEY!,
      windowSeconds: 300,
      maximumHits: 10,
    });

    auth = {
      sessionVerifier: sessions,
      rateLimiter,
      router: createAuthRouter({
        database,
        provider,
        sessions,
        turnstile,
        rateLimiter,
        termsVersion: env.AUTH_TERMS_VERSION!,
        privacyVersion: env.AUTH_PRIVACY_VERSION!,
        ...(env.AUTH_EMAIL_REDIRECT_URL ? { emailRedirectTo: env.AUTH_EMAIL_REDIRECT_URL } : {}),
        allowedOrigins: [env.WEB_ORIGIN!],
      }),
    };
  }

  const wallet = database ? new WalletService(database) : undefined;
  const usage = database && wallet
    ? new UsageService(database, wallet, {
        replayWindowSeconds: env.USAGE_REPLAY_WINDOW_SECONDS,
      })
    : undefined;
  const payment = database && env.PAYMENT_PROVIDER === "sandbox"
    ? new PaymentService(
        database,
        new LocalSandboxPaymentAdapter(env.PAYMENT_SANDBOX_WEBHOOK_SECRET!),
        { intentLifetimeSeconds: env.PAYMENT_INTENT_LIFETIME_SECONDS },
      )
    : undefined;
  const billingRouter = database && wallet
    ? createBillingRouter({
        database,
        wallet,
        ...(payment ? { payment } : {}),
        csrfCookieName: auth?.sessionVerifier.csrfCookieName ?? "azlr_csrf",
        allowedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : [],
      })
    : undefined;

  const apiKeyService = database && env.API_KEY_HASH_PEPPER
    ? new ApiKeyService(database, env.API_KEY_HASH_PEPPER, env.API_KEY_PEPPER_VERSION)
    : undefined;
  const apiKeyRouter = apiKeyService
    ? createApiKeyRouter(apiKeyService, {
        csrfCookieName: auth?.sessionVerifier.csrfCookieName ?? "azlr_csrf",
        allowedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : [],
      })
    : undefined;

  const usageRouter = database && usage && auth
    ? createUsageRouter({
        database,
        usage,
        csrfCookieName: auth.sessionVerifier.csrfCookieName,
        allowedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : [],
        exportMaximumRows: env.USAGE_EXPORT_MAX_ROWS,
        exportLifetimeSeconds: env.USAGE_REPLAY_WINDOW_SECONDS,
      })
    : undefined;

  const eventsRouter = database && auth
    ? createEventStreamRouter({
        database,
        replayWindowSeconds: env.USAGE_REPLAY_WINDOW_SECONDS,
      })
    : undefined;

  const conversationRouter = database && auth
    ? createConversationRouter({
        database,
        csrfCookieName: auth.sessionVerifier.csrfCookieName,
        allowedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : [],
      })
    : undefined;

  const fileService = database && auth && env.FILE_UPLOAD_ENABLED && env.PRIVATE_UPLOAD_DIR
    ? new FileService(
        database,
        new LocalPrivateObjectStorage(env.PRIVATE_UPLOAD_DIR),
        new UnavailableFileScanner(),
      )
    : undefined;
  const fileRouter = fileService && auth
    ? createFileRouter({
        files: fileService,
        csrfCookieName: auth.sessionVerifier.csrfCookieName,
        allowedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : [],
      })
    : undefined;

  const notificationRouter = database && auth
    ? createNotificationRouter({
        database,
        csrfCookieName: auth.sessionVerifier.csrfCookieName,
        allowedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : [],
      })
    : undefined;

  const supportRouter = database && auth
    ? createSupportRouter({
        database,
        csrfCookieName: auth.sessionVerifier.csrfCookieName,
        allowedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : [],
      })
    : undefined;

  const contentRouter = database ? createContentRouter(database) : undefined;
  const adminRouter = database ? createAdminRouter({
    database,
    ...(queueMetrics ? {
      queueMetrics,
      queueJobReader: queueMetrics,
      queueFailedJobsReader: queueMetrics,
    } : {}),
  }) : undefined;

  // Limit unauthenticated gateway attempts by socket peer before any API-key hash lookup.
  // The per-key RPM/concurrency checks remain authoritative after successful authentication.
  const gatewayPreAuthRateLimiter = database && env.AUTH_RATE_LIMIT_HASH_KEY
    ? new AuthRateLimiter(database, {
        hashKey: env.AUTH_RATE_LIMIT_HASH_KEY,
        windowSeconds: 60,
        maximumHits: 600,
      })
    : undefined;
  const gatewayRouter = database && apiKeyService && usage
    ? createGatewayRouter({
        database,
        apiKeys: apiKeyService,
        ...(gatewayPreAuthRateLimiter ? { preAuthRateLimiter: gatewayPreAuthRateLimiter } : {}),
        enabled: env.GATEWAY_ENABLED,
        upstreamApproved: env.UPSTREAM_PROVIDER_APPROVED,
        settlementReady: env.BILLING_SETTLEMENT_ENABLED && env.USAGE_SETTLEMENT_ENABLED,
        usage,
        ...(env.GATEWAY_ENABLED ? { provider: new OpenRouterProviderAdapter(env.UPSTREAM_OPENROUTER_API_KEY!) } : {}),
      })
    : undefined;

  const app = createApp({
    ...(database ? { database } : {}),
    ...(auth ? {
      authRouter: auth.router,
      sessionVerifier: auth.sessionVerifier,
      authRateLimiter: auth.rateLimiter,
    } : {}),
    ...(billingRouter ? { billingRouter } : {}),
    ...(apiKeyRouter ? { apiKeyRouter } : {}),
    ...(gatewayRouter ? { gatewayRouter } : {}),
    ...(usageRouter ? { usageRouter } : {}),
    ...(eventsRouter ? { eventsRouter } : {}),
    ...(conversationRouter ? { conversationRouter } : {}),
    ...(fileRouter ? { fileRouter } : {}),
    ...(notificationRouter ? { notificationRouter } : {}),
    ...(supportRouter ? { supportRouter } : {}),
    ...(contentRouter ? { contentRouter } : {}),
    ...(adminRouter ? { adminRouter } : {}),
  });
  const server = createServer(app);
  server.listen(env.API_PORT, env.API_HOST, () => {
    logger.info("api.server.started", {
      host: env.API_HOST,
      port: env.API_PORT,
      environment: env.NODE_ENV,
    });
  });

  const shutdown = (signal: NodeJS.Signals) => {
    logger.info("api.server.shutdown", { signal });
    server.close((error) => {
      if (error) {
        logger.error("api.server.shutdown.error");
        process.exitCode = 1;
      }
      void Promise.all([
        ...(queueMetrics ? [queueMetrics.close()] : []),
        ...(database ? [database.$disconnect()] : []),
      ]).catch(() => {
        logger.error("api.server.dependency_disconnect.error");
        process.exitCode = 1;
      });
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void start().catch(() => {
  logger.error("api.server.startup.failed", { code: "STARTUP_FAILED" });
  process.exitCode = 1;
});
