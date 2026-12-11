import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "../middleware";

const AUTH_COOKIE = "sb-project-auth-token";
const APP_URL = "https://app.example.com";

function makeRequest(opts: {
  path: string;
  method?: string;
  origin?: string | null;
  authed?: boolean;
}) {
  const headers = new Headers();
  if (opts.origin !== undefined && opts.origin !== null) {
    headers.set("origin", opts.origin);
  }
  if (opts.authed) {
    headers.set("cookie", `${AUTH_COOKIE}=fake-jwt`);
  }

  return new NextRequest(new URL(opts.path, APP_URL), {
    method: opts.method ?? "GET",
    headers,
  });
}

describe("middleware CSRF/Origin check", () => {
  const originalAppUrl = process.env.NEXT_PUBLIC_APP_URL;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = APP_URL;
  });

  afterEach(() => {
    process.env.NEXT_PUBLIC_APP_URL = originalAppUrl;
  });

  it("rejects unauthenticated API requests with 401 (unrelated to CSRF)", async () => {
    const req = makeRequest({ path: "/api/projects", method: "POST" });
    const res = middleware(req);
    expect(res.status).toBe(401);
  });

  it("rejects state-changing requests with NO Origin header (fail closed)", async () => {
    // This is the exact bypass in [[nextjs_middleware_csrf_origin_bypass]]:
    // requests without an Origin header used to sail through the old
    // `if (origin && ...)` check.
    const req = makeRequest({
      path: "/api/projects",
      method: "POST",
      authed: true,
      origin: null,
    });
    const res = middleware(req);
    expect(res.status).toBe(403);
  });

  it("rejects state-changing requests with a mismatched Origin", async () => {
    const req = makeRequest({
      path: "/api/projects",
      method: "POST",
      authed: true,
      origin: "https://evil.example.com",
    });
    const res = middleware(req);
    expect(res.status).toBe(403);
  });

  it("allows state-changing requests with a matching Origin", async () => {
    const req = makeRequest({
      path: "/api/projects",
      method: "POST",
      authed: true,
      origin: APP_URL,
    });
    const res = middleware(req);
    expect(res.status).toBe(200);
  });

  it("does not apply the Origin check to GET requests", async () => {
    const req = makeRequest({
      path: "/api/projects",
      method: "GET",
      authed: true,
      origin: null,
    });
    const res = middleware(req);
    expect(res.status).toBe(200);
  });

  it("fails closed when NEXT_PUBLIC_APP_URL is not configured", async () => {
    delete process.env.NEXT_PUBLIC_APP_URL;
    const req = makeRequest({
      path: "/api/projects",
      method: "POST",
      authed: true,
      origin: "https://app.example.com",
    });
    const res = middleware(req);
    expect(res.status).toBe(403);
  });

  // [[nextjs_middleware_csrf_origin_bypass]] の続き。前方一致（startsWith）だと
  // 許可した URL で始まる別のオリジンが通っていた。
  describe("Origin は許可したオリジンと完全に一致したときだけ通す", () => {
    function post(origin: string | null) {
      return middleware(
        makeRequest({ path: "/api/projects", method: "POST", authed: true, origin })
      );
    }

    it.each([
      ["許可の URL の後ろに文字を続けたホスト", "https://app.example.com.evil.example"],
      ["許可の URL の後ろにハイフンで続けたホスト", "https://app.example.com-evil.example"],
      ["@ を使った値", "https://app.example.com@evil.example"],
      ["ポートを足した値", "https://app.example.com:8443"],
      ["大文字にした値", "HTTPS://APP.EXAMPLE.COM"],
      ["大文字を混ぜて後ろに続けたホスト", "https://APP.example.com.evil.example"],
      ["末尾のスラッシュ", "https://app.example.com/"],
      ["パスを付けた値", "https://app.example.com/evil"],
      ["文字列の null", "null"],
      ["URL として読めない値", "not a url"],
      ["スキームの違い", "http://app.example.com"],
    ])("%s は 403 (%s)", (_label, origin) => {
      expect(post(origin).status).toBe(403);
    });

    it("許可の URL が localhost のとき、ポートの後ろに続けたホストは 403", () => {
      process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
      expect(post("http://localhost:3000.evil.example").status).toBe(403);
      expect(post("http://localhost:30001").status).toBe(403);
    });

    it("許可の URL が localhost のとき、同じオリジンは通す", () => {
      process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
      expect(post("http://localhost:3000").status).toBe(200);
    });

    it("許可の URL の末尾にスラッシュやパスがあっても、同じオリジンは通す", () => {
      process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com/";
      expect(post("https://app.example.com").status).toBe(200);
      process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com/app";
      expect(post("https://app.example.com").status).toBe(200);
    });

    it("許可の URL に大文字や既定のポートがあっても、ブラウザが送る形のオリジンは通す", () => {
      process.env.NEXT_PUBLIC_APP_URL = "https://App.Example.com:443";
      expect(post("https://app.example.com").status).toBe(200);
    });

    it("許可の URL が http(s) でないときは 403。オリジンが \"null\" になる URL で null を通さない", () => {
      process.env.NEXT_PUBLIC_APP_URL = "file:///tmp/app";
      expect(post("null").status).toBe(403);
      process.env.NEXT_PUBLIC_APP_URL = "data:text/plain,app";
      expect(post("null").status).toBe(403);
    });

    it("Origin ヘッダーが2つ届いたときは 403", () => {
      const headers = new Headers();
      headers.append("origin", APP_URL);
      headers.append("origin", "https://evil.example");
      headers.set("cookie", `${AUTH_COOKIE}=fake-jwt`);
      const req = new NextRequest(new URL("/api/projects", APP_URL), {
        method: "POST",
        headers,
      });
      expect(middleware(req).status).toBe(403);
    });

    it("許可の URL が URL として読めないときは 403 (fail closed)", () => {
      process.env.NEXT_PUBLIC_APP_URL = "not a url";
      expect(post("not a url").status).toBe(403);
    });
  });
});
