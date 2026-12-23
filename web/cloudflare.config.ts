import { bindings, defineConfig, defineWorker } from "cf/config";

export default defineConfig({
  worker: defineWorker({
    name: "angry-cat-oral-boards",
    entrypoint: "vinext/server/fetch-handler",
    compatibilityDate: "2026-08-15",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    observability: {
      enabled: true,
      headSamplingRate: 1,
    },
    env: {
      AUTH_DB: bindings.d1({ name: "angry-cat-auth", id: process.env.AUTH_DATABASE_ID }),
      BETTER_AUTH_URL: bindings.text(
        process.env.BETTER_AUTH_URL ?? "https://angry-cat-oral-boards.aranlucas.workers.dev",
      ),
      BETTER_AUTH_SECRET: bindings.secret(),
      BETTER_AUTH_CLIENT_ID: bindings.secret(),
      BETTER_AUTH_CLIENT_SECRET: bindings.secret(),
      INTERVIEWER_SUBS: bindings.secret(),
      OPERATOR_SUBS: bindings.text(process.env.OPERATOR_SUBS ?? ""),
      REPORT_LIBRARY_ENABLED: bindings.text("false"),
      REPORTS_TIMEZONE: bindings.text("America/Los_Angeles"),
      WEB_TOKEN_SECRET: bindings.secret(),
      INTERVIEW_REPORTS: bindings.r2({
        name: "pediatric-oral-boards-reports",
      }),
      INTERVIEWER_SERVICE: bindings.worker({
        worker: "esp32-angry-cat",
      }),
      SESSION_RATE_LIMITER: bindings.rateLimit({
        namespace: "842177",
        simple: {
          limit: 12,
          period: 60,
        },
      }),
      ASSETS: bindings.assets(),
    },
  }),
});
