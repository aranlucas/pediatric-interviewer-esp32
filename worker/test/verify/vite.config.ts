// Runs the interviewer Worker locally with fake credentials and throwaway storage.
// Portless picks the port; WEB is the only browser origin it accepts.
import { join } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { z } from "zod";

const { VERIFY_STATE: state, WEB: web } = z
  .object({ VERIFY_STATE: z.string().min(1), WEB: z.url() })
  .parse(process.env);

const text = (value: string) => ({ type: "text" as const, value });

export default defineConfig({
  root: join(import.meta.dirname, "../.."),
  // Vite allows one dev server per cache folder.
  cacheDir: join(state, "vite-api"),
  plugins: [
    cloudflare({
      persistState: { path: join(state, "api") },
      // Servers that start together race for the default inspector port.
      inspectorPort: false,
      // The AI binding would otherwise open a session with the Cloudflare login on this machine.
      remoteBindings: false,
      types: { generate: false },
      config: (loaded) => ({
        ...loaded,
        worker: {
          ...loaded.worker,
          entrypoint: join(import.meta.dirname, "worker.ts"),
          env: {
            ...loaded.worker.env,
            DEVICE_TOKEN: text("verify-device-token"),
            WEB_TOKEN_SECRET: text("verify-only-web-token-secret-0123456789"),
            WEB_ORIGINS: text(web),
            ZEROROUTER_API_KEY: text("not-a-real-key"),
          },
        },
      }),
    }),
  ],
});
