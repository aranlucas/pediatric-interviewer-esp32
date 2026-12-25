// Runs the web app locally with throwaway storage. worker.ts stands in for shared auth.
// Portless picks the port and sets PORTLESS_URL, the public origin.
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig, type Plugin } from "vite";
import vinext from "vinext";
import { z } from "zod";
import { loopbackOnly } from "../../../shared/test/loopback-only";

const { PORTLESS_URL: origin, VERIFY_STATE: state } = z
  .object({ PORTLESS_URL: z.url(), VERIFY_STATE: z.string().min(1) })
  .parse(process.env);

const root = fileURLToPath(new URL("../../", import.meta.url));

// vinext downloads the app's fonts from these hosts while it serves the first page.
loopbackOnly("fonts.googleapis.com", "fonts.gstatic.com");

function withStandIn(code: string, file: string) {
  const replaced = code.replaceAll(
    "https://auth.aranlucas.workers.dev/api/auth",
    `${origin}/verify/shared-auth`,
  );

  if (replaced.includes("auth.aranlucas.workers.dev")) {
    throw new Error(`${file} names shared auth in another way. Update this config.`);
  }

  return replaced;
}

/** Swaps shared auth's address in every served module, wherever the app keeps it. */
const standInForSharedAuth: Plugin = {
  name: "verify:shared-auth",
  enforce: "pre",
  // Runs before the server listens, so a swap that finds nothing stops the launch.
  configResolved() {
    const sources = globSync("**/*.{ts,tsx,js,jsx,mjs}", {
      cwd: root,
      exclude: ["**/node_modules/**", "**/.*/**", "test/**", "*.config.*"],
    });

    const swapped = sources.filter((file) => {
      const code = readFileSync(join(root, file), "utf8");

      return withStandIn(code, file) !== code;
    });

    if (swapped.length === 0) {
      throw new Error(
        "No source file names shared auth, so nothing was swapped. Update this config.",
      );
    }

    console.log(`verify: shared auth is swapped in ${swapped.join(", ")}`);
  },
  transform(code, id) {
    const replaced = withStandIn(code, id);

    return replaced === code ? undefined : { code: replaced, map: null };
  },
};

const text = (value: string) => ({ type: "text" as const, value });

export default defineConfig({
  root,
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
