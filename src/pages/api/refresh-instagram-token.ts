import type { APIRoute } from "astro";
import { captureException, flushTelemetry, logger, withCronMonitor, type LogAttributes } from "@services/sentry";
import { getInstagramRenewalConfig, refreshInstagramToken } from "@services/instagram-token";
import { updateEnvVar, redeployLatestProduction, VercelRequestError } from "@services/vercel";
import { withRetry } from "@utils/retry";

const CRON_SCHEDULE = "0 13 * * 1"; // Every Monday at 13:00 UTC (matches vercel.json)

export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  const startedAt = Date.now();
  const context = { service: "instagram-cron", run_id: crypto.randomUUID() };
  let step = "authorization";

  async function runStep<T>(name: string, fn: (attributes: LogAttributes) => T | Promise<T>, retryUpdate = false): Promise<T> {
    step = name;
    const attempts = retryUpdate ? 2 : 1;
    const shouldRetry = (error: unknown) => error instanceof VercelRequestError && error.retryable;
    let attempt = 0;
    return withRetry(async () => {
      attempt++;
      const attemptStartedAt = Date.now();
      const attributes = { ...context, step: name, attempt };
      logger.info("cron.step.started", attributes);
      try {
        const value = await fn(attributes);
        logger.info("cron.step.completed", { ...attributes, duration_ms: Date.now() - attemptStartedAt });
        return value;
      } catch (error: unknown) {
        logger.warn("cron.step.failed", {
          ...attributes,
          duration_ms: Date.now() - attemptStartedAt,
          will_retry: attempt < attempts && shouldRetry(error),
        });
        throw error;
      } finally {
        // Persist progress even if a later step is killed by the runtime.
        await flushTelemetry();
      }
    }, attempts, 2000, shouldRetry);
  }

  try {
    const cronSecret = process.env.CRON_SECRET || import.meta.env.CRON_SECRET;
    const authHeader = request.headers.get("Authorization");

    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
      logger.warn("cron.authorization.failed", {
        ...context, step, has_cron_secret: !!cronSecret, has_auth_header: !!authHeader,
      });
      const error = new Error("Instagram token refresh unauthorized: invalid or missing CRON_SECRET");
      captureException(error, {
        tags: { ...context, step },
        extra: { hasCronSecret: !!cronSecret, hasAuthHeader: !!authHeader },
      });
      return new Response("Unauthorized", { status: 401 });
    }

    logger.info("cron.started", { ...context, step });

    const renewal = await withCronMonitor("refresh-instagram-token", CRON_SCHEDULE, async () => {
      const { envId, instagram } = await runStep("configuration", (attributes) => {
        const envId = process.env.VERCEL_INSTAGRAM_ENV_ID || import.meta.env.VERCEL_INSTAGRAM_ENV_ID;
        const vercelToken = process.env.VERCEL_TOKEN || import.meta.env.VERCEL_TOKEN;
        const projectId = process.env.VERCEL_PROJECT_ID || import.meta.env.VERCEL_PROJECT_ID;
        if (!envId || !vercelToken || !projectId) {
          throw new Error("Missing Vercel credentials for Instagram token renewal");
        }
        const instagram = getInstagramRenewalConfig();
        logger.info("cron.configuration.validated", { ...attributes, auth_mode: instagram.mode });
        return { envId, instagram };
      });

      const refreshed = await runStep("refresh_token", (attributes) => refreshInstagramToken(instagram, attributes));
      logger.info("cron.token.renewed", {
        ...context, step, expires_at: refreshed.expiresAt, expires_in: refreshed.expiresIn,
      });

      await runStep("update_environment", (attributes) => updateEnvVar(envId, refreshed.accessToken, attributes), true);

      // A lost POST response can still mean Vercel created the deployment.
      const deploymentId = await runStep("redeploy", (attributes) =>
        redeployLatestProduction(startedAt + 90_000, attributes),
      );
      return { expiresAt: refreshed.expiresAt, expiresIn: refreshed.expiresIn, deploymentId };
    });

    logger.info("cron.completed", { ...context, duration_ms: Date.now() - startedAt });

    return new Response(
      JSON.stringify({
        success: true,
        ...renewal,
        deploymentState: "READY",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err: unknown) {
    const eventId = captureException(err, { tags: { ...context, step } });
    logger.error("cron.failed", {
      ...context, step, duration_ms: Date.now() - startedAt, sentry_event_id: eventId,
    });
    return new Response(
      JSON.stringify({ error: "Instagram token renewal failed. Check Sentry for details." }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  } finally {
    await flushTelemetry();
  }
};
