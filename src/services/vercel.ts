import { flushTelemetry, logger, type LogAttributes } from "@services/sentry";
import type { VercelAPIResponse } from "@dto/vercel";
import { setTimeout } from "node:timers/promises";

const vercelToken = () => process.env.VERCEL_TOKEN || import.meta.env.VERCEL_TOKEN;
const projectId = () => process.env.VERCEL_PROJECT_ID || import.meta.env.VERCEL_PROJECT_ID;

export class VercelRequestError extends Error {
  constructor(operation: string, readonly retryable: boolean, status?: number) {
    super(status ? `Vercel ${operation} returned HTTP ${status}` : `Vercel ${operation} request failed or timed out`);
  }
}

async function vercelRequest(
  operation: string,
  url: string,
  options: RequestInit,
  context: LogAttributes
): Promise<VercelAPIResponse> {
  const attributes = { ...context, operation };
  logger.info("vercel.request.started", attributes);
  let response: Response;
  try {
    response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(5000) });
  } catch {
    logger.error("vercel.request.failed", attributes);
    throw new VercelRequestError(operation, true);
  }
  const status = response.status;
  logger.info("vercel.response.received", { ...attributes, http_status: status });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new VercelRequestError(operation, status === 429 || status >= 500, status);
  }
  if (options.method === "PATCH") {
    // An accepted PATCH may have an empty body. Its response can also contain the secret.
    await response.body?.cancel().catch(() => {});
    return {};
  }
  try {
    return await response.json() as VercelAPIResponse;
  } catch {
    throw new Error(`Vercel ${operation} returned an unreadable response`);
  }
}

export async function updateEnvVar(envId: string, value: string, context: LogAttributes = {}): Promise<void> {
  await vercelRequest("update_environment", `https://api.vercel.com/v9/projects/${projectId()}/env/${envId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${vercelToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  }, context);
}

export async function redeployLatestProduction(deadline: number, context: LogAttributes): Promise<string> {
  const deploymentsData = await vercelRequest(
    "lookup_deployment",
    `https://api.vercel.com/v6/deployments?projectId=${projectId()}&target=production&state=READY&limit=1`,
    { headers: { Authorization: `Bearer ${vercelToken()}` } },
    context
  );
  const latestDeployment = deploymentsData?.deployments?.[0];
  if (!latestDeployment?.uid || !latestDeployment?.name) {
    logger.error("vercel.deployment.not_found", context);
    throw new Error("Could not find latest Vercel deployment to redeploy");
  }

  logger.info("vercel.deployment.selected", { ...context, source_deployment_id: latestDeployment.uid });
  const redeployData = await vercelRequest("create_deployment", "https://api.vercel.com/v13/deployments?forceNew=1", {
    method: "POST",
    headers: { Authorization: `Bearer ${vercelToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ deploymentId: latestDeployment.uid, name: latestDeployment.name, target: "production" }),
  }, context);

  if (typeof redeployData?.id !== "string" || !/^dpl_[a-zA-Z0-9]+$/.test(redeployData.id)) {
    logger.error("vercel.deployment.missing_id", context);
    throw new Error("Vercel redeploy response did not include a deployment ID");
  }
  const deploymentId = redeployData.id;
  const attributes = { ...context, deployment_id: deploymentId };
  logger.info("vercel.deployment.requested", attributes);
  await flushTelemetry();

  let state = redeployData.readyState;
  while (state !== "READY" && state !== "ERROR" && state !== "CANCELED" && state !== "BLOCKED") {
    if (Date.now() >= deadline) {
      logger.warn("vercel.deployment.pending", attributes);
      throw new Error("Vercel accepted the redeploy, but its final status could not be confirmed in time");
    }

    try {
      const deployment = await vercelRequest("check_deployment", `https://api.vercel.com/v13/deployments/${deploymentId}`, {
        headers: { Authorization: `Bearer ${vercelToken()}` },
      }, attributes);
      state = deployment?.readyState;
    } catch (error) {
      if (!(error instanceof VercelRequestError && error.retryable)) throw error;
    }
    if (state === "READY" || state === "ERROR" || state === "CANCELED" || state === "BLOCKED") break;
    await setTimeout(Math.min(5000, Math.max(0, deadline - Date.now())));
  }
  if (state !== "READY") {
    logger.error("vercel.deployment.failed", { ...attributes, deployment_state: state });
    throw new Error(`Vercel production deployment ended in state ${state}`);
  }
  logger.info("vercel.deployment.ready", attributes);
  return deploymentId;
}
