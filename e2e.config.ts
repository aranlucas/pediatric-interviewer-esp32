import { scriptedInterview } from "./worker/test/scripted-interview";
import type { E2EConfig } from "e2e";
import { web } from "@e2e-dev/web";

export default {
  tests: "e2e/**/*.e2e.ts",
  services: { interviewer: { start: scriptedInterview } },
  targets: [
    {
      engine: web({ viewport: { width: 1440, height: 1000 } }),
      app: {
        url: "http://127.0.0.1:3000",
        command: {
          executable: "pnpm",
          args: [
            "--dir",
            "web",
            "exec",
            "vite",
            "preview",
            "--host",
            "127.0.0.1",
            "--port",
            "3000",
            "--strictPort",
          ],
        },
      },
    },
  ],
  workers: 1,
  retries: 0,
  trace: "retain-on-failure",
  reporters: ["list", "junit"],
} satisfies E2EConfig;
