import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Emit a self-contained server bundle (.next/standalone/server.js) for Cloud Run.
  output: "standalone",
  // The cockpit is a pure client/SSR app with no remote images; keep the build hermetic.
  reactStrictMode: true,
};

export default nextConfig;
