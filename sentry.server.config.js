import * as Sentry from "@sentry/astro";

Sentry.init({
  dsn: "https://ba764ac3c6df29b30c78f11cb8f71948@o4509476670603264.ingest.us.sentry.io/4510891995365377",
  environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  sendDefaultPii: false,
  enableLogs: true,
  beforeBreadcrumb(breadcrumb) {
    const url = breadcrumb.data?.url;
    // Meta's OAuth operations require query parameters that carry credentials.
    if (typeof url === "string" && /^https:\/\/(graph\.(facebook|instagram)\.com|api\.vercel\.com)(?:\/|$)/.test(url)) {
      return null;
    }
    return breadcrumb;
  },
  beforeSend(event) {
    if (event.tags?.service === "instagram-cron" || event.request?.url?.includes("/api/refresh-instagram-token")) {
      delete event.request;
    }
    return event;
  },
});
