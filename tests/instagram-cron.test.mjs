import assert from "node:assert/strict";
import { after, before, beforeEach, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as Sentry from "@sentry/astro";
import { createServer } from "vite";

const credentials = {
  CRON_SECRET: "fake-cron-credential",
  VERCEL_INSTAGRAM_ENV_ID: "env_test",
  VERCEL_TOKEN: "fake-vercel-credential",
  VERCEL_PROJECT_ID: "prj_test",
  INSTAGRAM_AUTH_MODE: "instagram",
  INSTAGRAM_ACCESS_TOKEN: "fake-old-instagram-credential",
  INSTAGRAM_USER_ID: "1234",
  INSTAGRAM_GRAPH_API_VERSION: "v22.0",
  META_APP_ID: "100",
  META_APP_SECRET: "fake-meta-credential",
};
const renewedToken = "fake-new-instagram-credential";
const envelopes = [];
const requests = [];
let server;
let route;

before(async () => {
  server = await createServer({
    configFile: false,
    envDir: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    plugins: [{
      name: "test-astro-env",
      resolveId(id) {
        if (id === "astro:env/server") return "\0astro:env/server";
      },
      load(id) {
        if (id === "\0astro:env/server") {
          return "export const getSecret = (name) => process.env[name];";
        }
      },
    }],
    resolve: {
      alias: {
        "@services": fileURLToPath(new URL("../src/services", import.meta.url)),
        "@utils": fileURLToPath(new URL("../src/utils", import.meta.url)),
      },
    },
  });
  // Exercise the SDK logger and monitor through a transport that cannot send to Sentry.
  Sentry.init({
    dsn: "https://test@example.invalid/1",
    environment: "production",
    enableLogs: true,
    defaultIntegrations: false,
    skipOpenTelemetrySetup: true,
    transport: () => ({
      send: async (envelope) => { envelopes.push(envelope); return { statusCode: 200 }; },
      flush: async () => true,
    }),
  });
  route = (await server.ssrLoadModule("/src/pages/api/refresh-instagram-token.ts")).GET;
});

beforeEach(() => {
  Object.assign(process.env, credentials);
  envelopes.length = 0;
  requests.length = 0;
});

after(async () => {
  await Sentry.close();
  await server?.close();
});

const successfulResponses = {
  "GET graph.instagram.com/refresh_access_token": () => Response.json({ access_token: renewedToken, expires_in: 5_184_000 }),
  "GET graph.instagram.com/v22.0/me": () => Response.json({ username: "estudioenzetti" }),
  "GET graph.instagram.com/v22.0/me/media": () => Response.json({ data: [] }),
  "PATCH api.vercel.com/v9/projects/prj_test/env/env_test": ({ body }) => {
    assert.deepEqual(JSON.parse(body), { value: renewedToken });
    return new Response(null, { status: 204 });
  },
  "GET api.vercel.com/v6/deployments": () => Response.json({ deployments: [{ uid: "dpl_Source123", name: "enzetti-law" }] }),
  "POST api.vercel.com/v13/deployments": () => Response.json({ id: "dpl_New123", readyState: "BUILDING" }),
  "GET api.vercel.com/v13/deployments/dpl_New123": () => Response.json({ readyState: "READY" }),
};

async function run(overrides = {}, authorized = true) {
  const failures = [];
  const fetchMock = mock.method(globalThis, "fetch", async (input, options = {}) => {
    const url = new URL(input);
    const key = `${options.method ?? "GET"} ${url.host}${url.pathname}`;
    requests.push(key);
    try {
      const respond = overrides[key] ?? successfulResponses[key];
      assert.ok(respond, `Unexpected mock request ${key}`);
      return respond(options, url);
    } catch (error) {
      failures.push(error);
      throw error;
    }
  });
  try {
    const headers = authorized ? { Authorization: `Bearer ${credentials.CRON_SECRET}` } : {};
    const response = await route({ request: new Request("http://localhost/api/refresh-instagram-token", { headers }) });
    assert.deepEqual(failures, []);
    const telemetry = JSON.stringify(envelopes);
    for (const secret of [...Object.values(credentials).filter(x => x.startsWith("fake-")), renewedToken]) {
      assert.ok(!telemetry.includes(secret), "Sentry envelope contained a mock secret");
    }
    return response;
  } finally {
    fetchMock.mock.restore();
  }
}

function assertFailedStep(step) {
  const logs = envelopes.flatMap(([, items]) => items.filter(([header]) => header.type === "log").flatMap(([, payload]) => payload.items));
  const related = logs.filter(log => log.attributes.service?.value === "instagram-cron");
  const failed = related.find(log => log.body === "cron.step.failed");
  assert.equal(failed?.attributes.step.value, step);
  assert.equal(new Set(related.map(log => log.attributes.run_id?.value)).size, 1);
  assert.ok(envelopes.some(([, items]) =>
    items.some(([header, payload]) => header.type === "check_in" && payload.status === "error"),
  ));
}

test("an expired Facebook token stops at validation without an exchange or Vercel writes", async () => {
  process.env.INSTAGRAM_AUTH_MODE = "facebook";
  const debug = "GET graph.facebook.com/v22.0/debug_token";
  const response = await run({
    [debug]: () => Response.json({
      data: { type: "USER", app_id: credentials.META_APP_ID, is_valid: false, expires_at: 1_700_000_000 },
    }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(requests, [debug]);
  assertFailedStep("refresh_token");
  assert.match(JSON.stringify(envelopes), /access token expired/);
});

test("an Instagram OAuth rejection records code 190 without leaking the URL or trying Vercel", async () => {
  const refresh = "GET graph.instagram.com/refresh_access_token";
  const response = await run({
    [refresh]: () => Response.json({ error: { code: 190, error_subcode: 463, message: renewedToken } }, { status: 400 }),
  });
  assert.equal(response.status, 500);
  assert.deepEqual(requests, [refresh]);
  assertFailedStep("refresh_token");
  assert.match(JSON.stringify(envelopes), /meta_subcode/);
});

test("a successful Facebook exchange with the same expiry leaves the variable alone", async () => {
  process.env.INSTAGRAM_AUTH_MODE = "facebook";
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const response = await run({
    "GET graph.facebook.com/v22.0/debug_token": () => Response.json({
      data: { type: "USER", app_id: credentials.META_APP_ID, is_valid: true, expires_at: expires },
    }),
    "GET graph.facebook.com/v22.0/oauth/access_token": () => Response.json({ access_token: renewedToken }),
  });
  assert.equal(response.status, 500);
  assert.ok(requests.every(key => !key.includes("api.vercel.com")));
  assertFailedStep("refresh_token");
  assert.match(JSON.stringify(envelopes), /meta\.token\.expiration_not_extended/);
});

test("media access is checked before the PATCH", async () => {
  const response = await run({
    "GET graph.instagram.com/v22.0/me/media": () => new Response(null, { status: 403 }),
  });
  assert.equal(response.status, 500);
  assert.ok(requests.every(key => !key.includes("api.vercel.com")));
  assertFailedStep("refresh_token");
});

test("a rejected variable update is reported once and stops before redeploy", async () => {
  const patch = "PATCH api.vercel.com/v9/projects/prj_test/env/env_test";
  const response = await run({ [patch]: () => new Response(renewedToken, { status: 403 }) });
  assert.equal(response.status, 500);
  assert.deepEqual(requests.filter(key => key.includes("api.vercel.com")), [patch]);
  assertFailedStep("update_environment");
});

test("a transient variable update failure retries the same value before requesting one deploy", async () => {
  const patch = "PATCH api.vercel.com/v9/projects/prj_test/env/env_test";
  let attempts = 0;
  const response = await run({
    [patch]: options => {
      assert.deepEqual(JSON.parse(options.body), { value: renewedToken });
      return ++attempts === 1 ? new Response(null, { status: 503 }) : new Response(null, { status: 204 });
    },
  });
  assert.equal(response.status, 200);
  assert.equal(attempts, 2);
  assert.equal(requests.filter(key => key === "POST api.vercel.com/v13/deployments").length, 1);
});

test("a redeploy request rejected by Vercel is never reissued", async () => {
  const post = "POST api.vercel.com/v13/deployments";
  const response = await run({ [post]: () => new Response(renewedToken, { status: 503 }) });
  assert.equal(response.status, 500);
  assert.equal(requests.filter(key => key === post).length, 1);
  assertFailedStep("redeploy");
  assert.doesNotMatch(JSON.stringify(envelopes), /vercel\.deployment\.requested/);
});

test("an accepted redeploy that fails the build records its deployment ID and an error", async () => {
  const response = await run({
    "GET api.vercel.com/v13/deployments/dpl_New123": () => Response.json({ readyState: "ERROR" }),
  });
  assert.equal(response.status, 500);
  assertFailedStep("redeploy");
  const telemetry = JSON.stringify(envelopes);
  assert.match(telemetry, /vercel\.deployment\.requested/);
  assert.match(telemetry, /vercel\.deployment\.failed/);
  assert.match(telemetry, /dpl_New123/);
  assert.doesNotMatch(telemetry, /vercel\.deployment\.ready/);
});

test("reports success and a successful check-in only after Vercel reports READY", async () => {
  const response = await run();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).deploymentState, "READY");
  const telemetry = JSON.stringify(envelopes);
  assert.ok(telemetry.indexOf("vercel.deployment.ready") > telemetry.indexOf("vercel.deployment.requested"));
  assert.match(telemetry, /"status":"ok"/);
});

test("distinguishes unauthorized requests from missing configuration", async () => {
  assert.equal((await run({}, false)).status, 401);
  assert.equal(requests.length, 0);
  assert.match(JSON.stringify(envelopes), /cron\.authorization\.failed/);
  envelopes.length = 0;
  delete process.env.VERCEL_INSTAGRAM_ENV_ID;
  assert.equal((await run()).status, 500);
  assert.equal(requests.length, 0);
  assertFailedStep("configuration");
});
