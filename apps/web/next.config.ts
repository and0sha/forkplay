import type { NextConfig } from "next";

const apiInternalUrl = (process.env.API_INTERNAL_URL?.trim() || "http://127.0.0.1:3001").replace(
  /\/+$/,
  "",
);
const sandboxPublicUrl = (
  process.env.SANDBOX_PUBLIC_URL?.trim() ||
  process.env.API_PUBLIC_URL?.trim() ||
  "http://127.0.0.1:3001"
).replace(/\/+$/, "");

const nextConfig: NextConfig = {
  transpilePackages: ["@forkplay/shared"],
  images: {
    unoptimized: true,
  },
  webpack: (config) => {
    config.resolve.alias = {
      ...config.resolve.alias,
      "@react-native-async-storage/async-storage": false,
      "pino-pretty": false,
    };
    return config;
  },
  async redirects() {
    return [
      {
        source: "/api/sandbox/:path*",
        destination: `${sandboxPublicUrl}/api/sandbox/:path*`,
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: "/api/:path((?!sandbox/).*)",
        destination: `${apiInternalUrl}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
