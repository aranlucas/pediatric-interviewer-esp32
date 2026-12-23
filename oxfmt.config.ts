import type { OxfmtConfig } from "oxfmt";
import base from "@aranlucas/oxforge/format-config";

const baseConfig: OxfmtConfig = base;

const config: OxfmtConfig = {
  ...baseConfig,
  ignorePatterns: [
    ...(baseConfig.ignorePatterns ?? []),
    "firmware/*/third_party/**",
    "**/.cloudflare/**",
    "**/next-env.d.ts",
  ],
};

export default config;
