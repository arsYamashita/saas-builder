// ============================================================
// return-url.ts — Unit Tests
// ============================================================

import { describe, it, expect } from "vitest";
import { getAppOrigin, resolveReturnUrl } from "../return-url";

const ORIGIN = "https://app.example.com";
const FALLBACK = `${ORIGIN}/checkout/success`;

describe("getAppOrigin", () => {
  it("パスや末尾の / を落としてオリジンだけを返す", () => {
    expect(getAppOrigin("https://app.example.com/")).toBe(ORIGIN);
    expect(getAppOrigin("http://localhost:3000/base")).toBe(
      "http://localhost:3000"
    );
  });

  it("値が無いか、http(s) でなければ例外を投げる", () => {
    expect(() => getAppOrigin(undefined)).toThrow();
    expect(() => getAppOrigin("")).toThrow();
    expect(() => getAppOrigin("not a url")).toThrow();
    expect(() => getAppOrigin("javascript:alert(1)")).toThrow();
  });
});

describe("resolveReturnUrl", () => {
  it.each([undefined, null, ""])("%j のときは fallback を返す", (value) => {
    expect(resolveReturnUrl(value, ORIGIN, FALLBACK)).toBe(FALLBACK);
  });

  it.each([
    ["/checkout/success", `${ORIGIN}/checkout/success`],
    ["/", `${ORIGIN}/`],
    [
      "/checkout/success?session_id={CHECKOUT_SESSION_ID}",
      `${ORIGIN}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    ],
    ["/plans#top", `${ORIGIN}/plans#top`],
    [`${ORIGIN}/checkout/success`, `${ORIGIN}/checkout/success`],
    [`${ORIGIN}`, `${ORIGIN}/`],
    ["HTTPS://APP.EXAMPLE.COM/x", `${ORIGIN}/x`],
    ["https://app.example.com:443/x", `${ORIGIN}/x`],
  ])("%j は受け取り %j を返す", (value, expected) => {
    expect(resolveReturnUrl(value, ORIGIN, FALLBACK)).toBe(expected);
  });

  it.each([
    "https://evil.example/",
    "http://app.example.com/",
    "https://app.example.com:8443/",
    "https://app.example.com.evil.example/",
    "https://app.example.comevil.example/",
    "https://app.example.com@evil.example/",
    "https://user@app.example.com/",
    "https://user:pass@app.example.com/",
    "//evil.example/",
    "///evil.example/",
    "/\\evil.example/",
    "\\\\evil.example/",
    "/x\\y",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,hi",
    "vbscript:msgbox(1)",
    "checkout/success",
    "./checkout/success",
    "?next=/x",
    "#frag",
    " https://evil.example/",
    "\thttps://evil.example/",
    "/a\nb",
    "/a\rb",
    "/a\u0000b",
    "/" + "a".repeat(2048),
    123,
    true,
    {},
    ["/checkout/success"],
  ])("%j は拒んで null を返す", (value) => {
    expect(resolveReturnUrl(value, ORIGIN, FALLBACK)).toBeNull();
  });

  it("オリジンが localhost の開発環境でも同じ規則で比べる", () => {
    const dev = "http://localhost:3000";
    expect(resolveReturnUrl("/x", dev, `${dev}/y`)).toBe(`${dev}/x`);
    expect(resolveReturnUrl("http://localhost:3001/x", dev, `${dev}/y`)).toBeNull();
    expect(resolveReturnUrl("http://127.0.0.1:3000/x", dev, `${dev}/y`)).toBeNull();
  });
});
