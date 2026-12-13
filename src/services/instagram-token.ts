import type {
  FacebookTokenDebugAPI,
  InstagramTokenRefreshResult,
  InstagramTokenResponseAPI,
  MetaErrorAPI,
} from "@dto/instagram";
import { logger, type LogAttributes } from "@services/sentry";

export const INSTAGRAM_PROFILE_FIELDS =
  "biography,followers_count,follows_count,media_count,profile_picture_url,username,name";
export const INSTAGRAM_MEDIA_FIELDS =
  "id,caption,media_type,media_url,thumbnail_url,permalink,like_count,comments_count,timestamp";

export function getInstagramConfig() {
  const mode = process.env.INSTAGRAM_AUTH_MODE || import.meta.env.INSTAGRAM_AUTH_MODE || "facebook";
  if (mode !== "facebook" && mode !== "instagram") {
    throw new Error("INSTAGRAM_AUTH_MODE must be facebook or instagram");
  }

  const accessToken = process.env.INSTAGRAM_ACCESS_TOKEN || import.meta.env.INSTAGRAM_ACCESS_TOKEN;
  const userId = process.env.INSTAGRAM_USER_ID || import.meta.env.INSTAGRAM_USER_ID;
  const version = process.env.INSTAGRAM_GRAPH_API_VERSION || import.meta.env.INSTAGRAM_GRAPH_API_VERSION || "v22.0";
  if (!/^v\d+\.0$/.test(version)) {
    throw new Error("Invalid INSTAGRAM_GRAPH_API_VERSION");
  }

  const appId = process.env.META_APP_ID || import.meta.env.META_APP_ID;
  const appSecret = process.env.META_APP_SECRET || import.meta.env.META_APP_SECRET;
  return {
    mode,
    accessToken,
    userId: mode === "instagram" ? "me" : userId,
    graphUrl: `https://graph.${mode === "instagram" ? "instagram" : "facebook"}.com/${version}`,
    appId,
    appSecret,
  };
}

async function metaRequest<T>(operation: string, url: URL, options: RequestInit, context: LogAttributes): Promise<T> {
  const attributes = { ...context, operation };
  logger.info("meta.request.started", attributes);
  let response: Response;
  try {
    response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(5000) });
  } catch {
    throw new Error(`Meta ${operation} request failed or timed out`);
  }
  if (!response.ok) {
    const data: MetaErrorAPI | null = await response.json().catch(() => null);
    const code = data?.error?.code;
    const subcode = data?.error?.error_subcode;
    logger.warn("meta.request.rejected", {
      ...attributes,
      http_status: response.status,
      ...(typeof code === "number" && { meta_code: code }),
      ...(typeof subcode === "number" && { meta_subcode: subcode }),
    });
    throw new Error(`Meta ${operation} rejected the request (HTTP ${response.status})`);
  }
  try {
    return await response.json() as T;
  } catch {
    throw new Error(`Meta ${operation} returned an unreadable response`);
  }
}

async function inspectFacebookToken(token: string, graphUrl: string, appId: string, appSecret: string, context: LogAttributes) {
  const url = new URL(`${graphUrl}/debug_token`);
  url.searchParams.set("input_token", token);
  const data = await metaRequest<FacebookTokenDebugAPI>(
    "debug_facebook_token", url, { headers: { Authorization: `Bearer ${appId}|${appSecret}` } }, context,
  );
  const tokenData = data?.data;
  if (tokenData?.expires_at && tokenData.expires_at <= Date.now() / 1000) {
    logger.warn("meta.token.expired", context);
    throw new Error("Facebook access token expired. Reauthorization required.");
  }
  if (!tokenData?.is_valid) {
    logger.warn("meta.token.invalid", context);
    throw new Error("Facebook access token is invalid. Check the authorization in Meta.");
  }
  if (tokenData.app_id !== appId || tokenData.type !== "USER" ||
      !Number.isFinite(tokenData.expires_at) || tokenData.expires_at <= 0) {
    throw new Error("Facebook token exchange requires an expiring user token from the configured app.");
  }
  return tokenData.expires_at;
}

export function getInstagramRenewalConfig() {
  const config = getInstagramConfig();
  if (!config.accessToken || !config.userId) {
    throw new Error("Missing Instagram credentials");
  }
  if (config.mode === "facebook" && (!config.appId || !config.appSecret)) {
    throw new Error("Missing Meta app credentials");
  }
  return { ...config, accessToken: config.accessToken, userId: config.userId };
}

export async function refreshInstagramToken(
  config: ReturnType<typeof getInstagramRenewalConfig>,
  context: LogAttributes,
): Promise<InstagramTokenRefreshResult> {
  let result: InstagramTokenRefreshResult;
  if (config.mode === "instagram") {
    const url = new URL("https://graph.instagram.com/refresh_access_token");
    url.searchParams.set("grant_type", "ig_refresh_token");
    url.searchParams.set("access_token", config.accessToken);
    const data = await metaRequest<InstagramTokenResponseAPI>("refresh_instagram_token", url, {}, context);
    // Instagram's refresh operation returns a new 60-day lifetime. Reject short-lived
    // or incomplete responses before overwriting the working token in Vercel.
    if (typeof data?.access_token !== "string" || !data.access_token || !Number.isFinite(data.expires_in) ||
        typeof data.expires_in !== "number" || data.expires_in < 30 * 24 * 60 * 60) {
      throw new Error("Instagram renewal did not return a long-lived token");
    }
    result = {
      accessToken: data.access_token,
      expiresIn: data.expires_in,
      expiresAt: new Date(Date.now() + data.expires_in * 1000).toISOString(),
    };
  } else {
    const { appId, appSecret } = config;
    if (!appId || !appSecret) throw new Error("Missing Meta app credentials");

    const previousExpiry = await inspectFacebookToken(config.accessToken, config.graphUrl, appId, appSecret, context);
    const url = new URL(`${config.graphUrl}/oauth/access_token`);
    url.searchParams.set("grant_type", "fb_exchange_token");
    url.searchParams.set("client_id", appId);
    url.searchParams.set("client_secret", appSecret);
    url.searchParams.set("fb_exchange_token", config.accessToken);
    const data = await metaRequest<InstagramTokenResponseAPI>("exchange_facebook_token", url, {}, context);
    if (typeof data?.access_token !== "string" || !data.access_token) {
      throw new Error("Facebook token exchange returned no access token");
    }
    const expiresAt = await inspectFacebookToken(data.access_token, config.graphUrl, appId, appSecret, context);
    if (expiresAt <= previousExpiry) {
      logger.warn("meta.token.expiration_not_extended", context);
      throw new Error("Facebook token exchange did not extend expiration. Configure INSTAGRAM_AUTH_MODE=instagram with an Instagram Login token.");
    }
    result = {
      accessToken: data.access_token,
      expiresIn: Math.floor(expiresAt - Date.now() / 1000),
      expiresAt: new Date(expiresAt * 1000).toISOString(),
    };
  }

  // Validate the same fields the home renders before persisting the credential.
  const profile = new URL(`${config.graphUrl}/${encodeURIComponent(config.userId)}`);
  profile.searchParams.set("fields", INSTAGRAM_PROFILE_FIELDS);
  const media = new URL(`${profile.pathname}/media`, profile.origin);
  media.searchParams.set("fields", INSTAGRAM_MEDIA_FIELDS);
  media.searchParams.set("limit", "1");
  const options = { headers: { Authorization: `Bearer ${result.accessToken}` } };
  const [account, posts] = await Promise.all([
    metaRequest<{ username?: string }>("verify_profile", profile, options, context),
    metaRequest<{ data?: unknown[] }>("verify_media", media, options, context),
  ]);
  if (!account?.username || !Array.isArray(posts?.data)) {
    throw new Error("Renewed token cannot read the Instagram profile and media");
  }
  return result;
}
