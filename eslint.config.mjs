import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  globalIgnores([".next/**", "node_modules/**", "next-env.d.ts", "agent/**", "docs/**", "screenshots/**", "public/**"]),
  ...nextVitals,
  ...nextTs,
]);
