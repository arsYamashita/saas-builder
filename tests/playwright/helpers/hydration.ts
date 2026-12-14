import { expect, type Locator } from "@playwright/test";

/**
 * React がこの要素を受け持つまで待つ。
 *
 * `page.goto` は load まで待つが、開発用のサーバーでは load のあとも
 * hydration が続くことがある。その間に入力した値は React の状態に入らず、
 * hydration のあとの最初の再描画で、状態の値（空文字）に戻される。
 * CI の webkit では、問い合わせフォームとプラン、コンテンツの作成フォームで
 * 最初に入力した欄だけが空になり、送信が成功しなかった。
 *
 * 判定は React の内部の情報による。要素には React が `__reactFiber$<乱数>` の
 * キーで fiber を付ける。付くのは描画の途中（確定の前）なので、React 自身の
 * getNearestMountedFiber と同じ判定で、その fiber が確定済みの木に入っているかを見る。
 * alternate の無い fiber を親へたどる間に、まだ確定していない印（Placement = 2、
 * Hydrating = 4096）が付いた fiber があれば、まだ確定していない。たどった先が
 * 根（tag 3 の HostRoot）でなければ、木から外れている。alternate のある祖先で
 * たどるのを止めるのは、Next に同梱の React 19（react-dom-client の
 * getNearestMountedFiber）と同じである。React 18 は根まで印を見続けていた。
 *
 * 最初は根の alternate が確定済みの木を指すかで見たが、最初の hydration の途中でも
 * 通ってしまう（Codex と Gemini の指摘）。次に「要素の fiber に alternate があるか、
 * 根が確定済みの木そのものか」で見たが、描き直されずに残った要素では根が古いままで、
 * いつまでも通らなかった（手元の30回で55件が時間切れ）。
 *
 * 要素は毎回 locator で引き直す。待つ間に要素が作り直されても、新しい要素を見る。
 */
export async function waitForHydration(
  locator: Locator,
  options: { timeout?: number } = {},
): Promise<void> {
  const timeout = options.timeout ?? 15000;
  // 1回の評価には短い上限を付け、要素がまだ無い、作り直された、などで評価が
  // 例外を出しても、全体の上限までは見直す (expect.poll は例外で打ち切られる)。
  await expect(async () => {
    const state = await locator.evaluate(
      (el) => {
        type Fiber = {
          tag: number;
          return: Fiber | null;
          alternate: Fiber | null;
          flags: number;
        };
        const HOST_ROOT = 3;
        if (!el.isConnected) return "要素が文書から外れている";
        const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
        if (!key) return "React の fiber がまだ付いていない";
        const UNCOMMITTED = 2 | 4096; // Placement | Hydrating
        const own = (el as unknown as Record<string, Fiber>)[key];
        let nearestMounted: Fiber | null = own;
        let node = own;
        for (
          let next: Fiber | null = own;
          next && !next.alternate;
          next = node.return
        ) {
          node = next;
          if ((node.flags & UNCOMMITTED) !== 0) nearestMounted = node.return;
        }
        while (node.return) node = node.return;
        if (node.tag !== HOST_ROOT) return "木から外れている";
        return nearestMounted === own ? "ok" : "hydration の確定を待っている";
      },
      undefined,
      { timeout: 1000 },
    );
    expect(state, "React が要素を受け持つまで待つ").toBe("ok");
  }).toPass({ timeout });
}
