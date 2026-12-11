import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

const protectedPrefixes = [
  "/dashboard",
  "/users",
  "/billing",
  "/affiliate",
  "/content",
  "/plans",
  "/projects",
  "/templates",
  "/settings",
  "/scoreboard",
  "/provider-scoreboard",
  "/api/projects",
  "/api/billing",
  "/api/generation-runs",
  "/api/domain",
  "/api/documents",
  "/api/scoreboard",
  "/api/provider-scoreboard",
];

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  const needsAuth = protectedPrefixes.some((prefix) =>
    pathname.startsWith(prefix)
  );

  if (!needsAuth) {
    return NextResponse.next();
  }

  const hasSupabaseCookie = req.cookies
    .getAll()
    .some((c) => c.name.startsWith("sb-") && c.name.includes("auth-token"));

  if (!hasSupabaseCookie) {
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const loginUrl = new URL("/auth/login", req.url);
    return NextResponse.redirect(loginUrl);
  }

  // CSRF: verify Origin for state-changing API requests.
  // A missing Origin (or missing appUrl config) must fail closed, not be
  // treated as trusted — otherwise requests without an Origin header (e.g.
  // some cross-site form POSTs) bypass the check entirely.
  // See [[nextjs_middleware_csrf_origin_bypass]].
  // The Origin header must equal the configured app origin exactly. A prefix
  // match (startsWith) let look-alike origins such as
  // "https://app.example.com.evil.example" or "https://app.example.com:8443"
  // through.
  if (pathname.startsWith("/api/") && req.method !== "GET") {
    const origin = req.headers.get("origin");
    const allowedOrigin = toOrigin(process.env.NEXT_PUBLIC_APP_URL);
    if (!origin || !allowedOrigin || origin !== allowedOrigin) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
  }

  return NextResponse.next();
}

// Serialized origin (scheme://host[:port]) of the configured app URL, or null
// when it is missing or not a parseable http(s) URL (fail closed). Browsers
// send the Origin header in exactly this serialized form, so the header is
// compared as a string instead of being parsed leniently.
function toOrigin(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export const config = {
  matcher: [
    "/dashboard/:path*",
    "/users/:path*",
    "/billing/:path*",
    "/affiliate/:path*",
    "/content/:path*",
    "/plans/:path*",
    "/projects/:path*",
    "/templates/:path*",
    "/settings/:path*",
    "/scoreboard/:path*",
    "/provider-scoreboard/:path*",
    "/api/projects/:path*",
    "/api/billing/:path*",
    "/api/generation-runs/:path*",
    "/api/domain/:path*",
    "/api/documents/:path*",
    "/api/scoreboard/:path*",
    "/api/provider-scoreboard/:path*",
  ],
};
