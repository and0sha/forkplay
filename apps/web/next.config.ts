import type { NextConfig } from "next";

const apiInternalUrl = process.env.API_INTERNAL_URL?.trim() || "http://127.0.0.1:3001";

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
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${apiInternalUrl}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
