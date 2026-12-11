// ============================================================
// 決済のあとの戻り先 URL の検査
// ============================================================
// 要求の本文から来た successUrl / cancelUrl を、アプリ自身のオリジン
// （NEXT_PUBLIC_APP_URL）の中に限る。外のサイトへ送るオープンリダイレクトを
// 防ぐため、前方一致では比べず、new URL(...).origin の完全一致で比べる。
//
// 受け取る形は次の2つだけ。
//   - "/" で始まる相対のパス（"//" で始まる物は拒む）
//   - アプリと同じオリジンの絶対 URL（利用者情報 user:pass@ つきは拒む）
// バックスラッシュと制御文字を含む値は、URL の解析で消えたり "/" に
// 読み替えられたりして、Stripe 側の解釈とずれうるので、解析の前に拒む。
// ============================================================

const MAX_RETURN_URL_LENGTH = 2048;

// 制御文字（0x00-0x1F, 0x7F）かバックスラッシュを含むか。
// 正規表現で書くと ESLint の no-control-regex に掛かるので、文字コードで見る。
function hasUnsafeChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

/**
 * NEXT_PUBLIC_APP_URL からアプリのオリジンを取り出す。値が無いか、
 * http/https の URL でなければ例外を投げる（設定の誤りなので 500 にする）。
 */
export function getAppOrigin(
  appUrl: string | undefined = process.env.NEXT_PUBLIC_APP_URL
): string {
  if (!appUrl) {
    throw new Error("NEXT_PUBLIC_APP_URL is not set");
  }
  const url = new URL(appUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("NEXT_PUBLIC_APP_URL must be an http(s) URL");
  }
  return url.origin;
}

/**
 * 本文から来た戻り先を検査し、Stripe に渡す絶対 URL を返す。
 * 値が undefined / null / "" のときは fallback を返す。
 * アプリのオリジンの外を指す値や、形の正しくない値には null を返す。
 */
export function resolveReturnUrl(
  value: unknown,
  appOrigin: string,
  fallback: string
): string | null {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  if (typeof value !== "string") return null;
  if (value.length > MAX_RETURN_URL_LENGTH) return null;
  if (hasUnsafeChars(value)) return null;

  let url: URL;
  try {
    if (value.startsWith("/")) {
      if (value.startsWith("//")) return null;
      url = new URL(value, appOrigin);
    } else {
      // 相対のパスは "/" で始まる物だけを受け取る。"checkout/success" の
      // ような値は、ここで基準なしに解析して例外になり、null を返す。
      url = new URL(value);
    }
  } catch {
    return null;
  }

  if (url.origin !== appOrigin) return null;
  if (url.username !== "" || url.password !== "") return null;
  return url.href;
}
