/** @type {import('next').NextConfig} */
const nextConfig = {
  // packages/* workspace packages ship raw TypeScript source (no build
  // step) — Next.js must transpile them like first-party app code.
  transpilePackages: ['@saas/payments', '@saas/auth', '@saas/secret-guard', '@saas/idempotency'],
  // next 16.5 の next dev は、AGENTS.md に Next の案内を書き足す。
  // このリポジトリの AGENTS.md は手で管理しているので、書き足しを止める。
  agentRules: false,
  experimental: {
    agentUpgrade: false,
    optimizePackageImports: ['lucide-react'],
    // instrumentation.ts's register() hook (env validation at startup) is
    // enabled by default in Next 15; see [[missing_env_validation_startup]].
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
        ],
      },
    ];
  },
};

module.exports = nextConfig;
