import { format } from "@aranlucas/oxforge/format";
import type { OxfmtConfig } from "oxfmt";

const config: OxfmtConfig = format({
  ignorePatterns: ["firmware/*/third_party/**", "**/.cloudflare/**", "**/next-env.d.ts"],
});

export default config;
