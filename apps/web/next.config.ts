import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  output: 'export',
  images: { unoptimized: true },
  ...(process.env.NODE_ENV === 'development' && {
    async rewrites() { return [{source:'/api/:path*',destination:(process.env.FLOW_API_URL || 'http://localhost:8795')+'/api/:path*'}]; },
  }),
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
