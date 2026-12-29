import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== "production";

const apiInternalUrl = (process.env.API_INTERNAL_URL?.trim() || "http://127.0.0.1:3001").replace(
  /\/+$/,
  "",
);
const sandboxPublicUrl = (
  process.env.SANDBOX_PUBLIC_URL?.trim() ||
  process.env.NEXT_PUBLIC_SANDBOX_URL?.trim() ||
  process.env.API_PUBLIC_URL?.trim() ||
  process.env.NEXT_PUBLIC_API_URL?.trim() ||
  (isDev ? "http://127.0.0.1:3001" : "")
).replace(/\/+$/, "");

function toOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function uniqueTokens(tokens: Array<string | null | undefined>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    const t = token?.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out.join(" ");
}

const sandboxOrigin =
  toOrigin(process.env.SANDBOX_PUBLIC_URL || process.env.NEXT_PUBLIC_SANDBOX_URL) ??
  toOrigin(sandboxPublicUrl) ??
  (isDev ? "http://127.0.0.1:3001" : null);
const apiPublicOrigin = toOrigin(process.env.API_PUBLIC_URL || process.env.NEXT_PUBLIC_API_URL);
const rpcOrigins = uniqueTokens([
  toOrigin(process.env.NEXT_PUBLIC_RPC_URL),
  toOrigin(process.env.RPC_URL),
  ...(isDev ? ["http://127.0.0.1:8545", "http://localhost:8545"] : []),
]);

const allowInsecureWs =
  isDev ||
  [
    process.env.SANDBOX_PUBLIC_URL,
    process.env.NEXT_PUBLIC_SANDBOX_URL,
    process.env.API_PUBLIC_URL,
    process.env.NEXT_PUBLIC_API_URL,
  ].some((u) => Boolean(u?.trim().startsWith("http://")));

const cspHeader = [
  "default-src 'self'",
  isDev ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'" : "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "media-src 'self' data: blob: https:",
  `frame-src ${uniqueTokens([
    "'self'",
    sandboxOrigin,
    ...(isDev ? ["http://127.0.0.1:3001", "http://localhost:3001"] : []),
  ])}`,
  `connect-src ${uniqueTokens([
    "'self'",
    apiPublicOrigin,
    sandboxOrigin,
    ...(isDev ? ["http://127.0.0.1:3001", "http://localhost:3001"] : []),
    ...(allowInsecureWs ? ["ws:"] : []),
    rpcOrigins,
    "wss:",
    "https:",
  ])}`,
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: cspHeader },
  ...(process.env.NODE_ENV === "production"
    ? [
        {
          key: "Strict-Transport-Security",
          value: "max-age=31536000; includeSubDomains",
        },
      ]
    : []),
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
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
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
  async redirects() {
    if (!sandboxPublicUrl) {
      return [];
    }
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
