// Runs the web app locally with throwaway storage. worker.ts stands in for shared auth.
// Portless picks the port and sets PORTLESS_URL, the public origin.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";
import vinext from "vinext";
import { z } from "zod";

const { PORTLESS_URL: origin, VERIFY_STATE: state } = z
  .object({ PORTLESS_URL: z.url(), VERIFY_STATE: z.string().min(1) })
  .parse(process.env);

const appAuth = fileURLToPath(new URL("../../lib/auth.ts", import.meta.url));

/** Swaps shared auth's address in the served code, so no request can reach the real one. */
const standInForSharedAuth: Plugin = {
  name: "verify:shared-auth",
  enforce: "pre",
  transform(code, id) {
    if (id.split("?")[0] !== appAuth) {
      return undefined;
    }

    const replaced = code.replaceAll(
      "https://auth.aranlucas.workers.dev/api/auth",
      `${origin}/verify/shared-auth`,
    );

    if (replaced === code || replaced.includes("auth.aranlucas.workers.dev")) {
      throw new Error("lib/auth.ts names shared auth in another way. Update this config.");
    }

    return { code: replaced, map: null };
  },
};

const text = (value: string) => ({ type: "text" as const, value });

export default defineConfig({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  // Vite allows one dev server per cache folder.
  cacheDir: join(state, "vite-web"),
  // Vite would find this one during the first sign-in and restart the Worker under it.
  environments: { rsc: { optimizeDeps: { include: ["jose", "jose/errors"] } } },
  // The interviewer Worker calls the socket check under this name.
  server: { allowedHosts: ["auth.internal"] },
  plugins: [
    standInForSharedAuth,
    vinext(),
    cloudflare({
      viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
      persistState: { path: join(state, "web") },
      // Servers that start together race for the default inspector port.
      inspectorPort: false,
      types: { generate: false },
      config: (loaded) => ({
        ...loaded,
        worker: {
          ...loaded.worker,
          entrypoint: fileURLToPath(new URL("worker.ts", import.meta.url)),
          env: {
            ...loaded.worker.env,
            BETTER_AUTH_URL: text(origin),
            BETTER_AUTH_CLIENT_ID: text("verify"),
            BETTER_AUTH_CLIENT_SECRET: text("verify-only-client-secret"),
            BETTER_AUTH_SECRET: text("verify-only-session-secret-32-characters"),
            INTERVIEWER_SUBS: text("alice,mallory"),
            WEB_TOKEN_SECRET: text("verify-only-web-token-secret-0123456789"),
          },
        },
      }),
    }),
  ],
});
