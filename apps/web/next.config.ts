import path from "node:path";
import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Workspace packages ship TypeScript source.
  transpilePackages: ["@ssos/ui", "@ssos/country-packs", "@ssos/auth", "@ssos/db"],
  // Lint runs as its own turbo task (`pnpm lint`), not inside `next build`.
  eslint: { ignoreDuringBuilds: true },
  // Serverless (Vercel, Amazon Linux): file tracing does not follow Prisma's engine out of the
  // pnpm store, so ship the rhel-openssl-3.0.x query engine and schema with every route.
  outputFileTracingRoot: path.join(__dirname, "../.."),
  outputFileTracingIncludes: {
    "/**": [
      "../../node_modules/.pnpm/@prisma+client@*/node_modules/.prisma/client/libquery_engine-rhel-openssl-3.0.x.so.node",
      "../../node_modules/.pnpm/@prisma+client@*/node_modules/.prisma/client/schema.prisma",
    ],
  },
  // Behind a proxy that rewrites x-forwarded-host, Server Actions reject the browser's Origin.
  // SSOS_ALLOWED_ORIGINS (comma-separated hosts) names the public hosts to accept.
  ...(process.env.SSOS_ALLOWED_ORIGINS
    ? {
        experimental: {
          serverActions: {
            allowedOrigins: process.env.SSOS_ALLOWED_ORIGINS.split(",").map((h) => h.trim()).filter(Boolean),
          },
        },
      }
    : {}),
};

export default withNextIntl(nextConfig);
