import { describe, it, expect } from "vitest";
import { findUnsourcedFields, groundingPatternsForTest } from "./grounding";
import type { SubsidyExtraction } from "./schema";

function extraction(overrides: {
  min?: number | null;
  max?: number | null;
  date?: string | null;
}): SubsidyExtraction {
  return {
    isRelevant: true,
    subsidyName: "テスト補助金",
    targetIndustries: [],
    amount: {
      min: overrides.min ?? null,
      max: overrides.max ?? null,
      unit: "JPY",
      description: null,
    },
    applicationDeadline: { date: overrides.date ?? null, description: null },
    summary: "テスト",
    sourceUrl: "https://example.go.jp/subsidy/",
    confidence: "high",
    unsourcedFields: [],
  };
}

describe("findUnsourcedFields — 金額", () => {
  it("(a) 本文「上限100万円」で AI が 1,000,000,000 を返すと amount.max が外れる", () => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000_000 }), "補助金の上限100万円")).toEqual([
      "amount.max",
    ]);
  });

  it("本文「上限100万円」で AI が 1,000,000 を返すと外れない", () => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "補助金の上限100万円")).toEqual([]);
  });

  it("null の金額は照合対象外", () => {
    expect(findUnsourcedFields(extraction({ min: null, max: null }), "数値のない本文")).toEqual([]);
  });

  it("min と max の両方が外れると min, max の順で返す", () => {
    expect(
      findUnsourcedFields(extraction({ min: 999, max: 888 }), "本文に金額の記載なし"),
    ).toEqual(["amount.min", "amount.max"]);
  });

  it("(d) 表記ゆれ「1,000,000円」「１００万円」はどちらも 1,000,000 と一致扱い", () => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "補助上限は1,000,000円です")).toEqual(
      [],
    );
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "補助上限は１００万円です")).toEqual(
      [],
    );
  });

  it("万+千+端数の複合表記も展開する (1万2千500円 = 12500)", () => {
    expect(findUnsourcedFields(extraction({ max: 12_500 }), "支給は1万2千500円")).toEqual([]);
  });

  it("P2-3 「1億円」から抽出した 100,000,000 は根拠あり", () => {
    expect(findUnsourcedFields(extraction({ max: 100_000_000 }), "補助上限1億円")).toEqual([]);
  });

  it("P2-3 「上限1億円」でも 100,000,000 と一致する", () => {
    expect(findUnsourcedFields(extraction({ max: 100_000_000 }), "上限1億円まで")).toEqual([]);
  });

  it("P2-3 「1千万円」から抽出した 10,000,000 は根拠あり", () => {
    expect(findUnsourcedFields(extraction({ max: 10_000_000 }), "補助上限1千万円")).toEqual([]);
  });

  it("P2-3 「1億2000万円」は 120,000,000 と一致する", () => {
    expect(findUnsourcedFields(extraction({ max: 120_000_000 }), "総額1億2000万円")).toEqual([]);
  });

  it("P2-3 「百万円」は 1,000,000 と一致する", () => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "上限百万円")).toEqual([]);
  });

  it("P2-4 空白で区切られた数字を連結しない: 「補助率1/2 100万円」は 1,000,000 と一致", () => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "補助率1/2 100万円")).toEqual([]);
  });

  it("P2-4 「補助率1/2 100万円」から 21,000,000 は作られない (捏造値は外れる)", () => {
    expect(findUnsourcedFields(extraction({ max: 21_000_000 }), "補助率1/2 100万円")).toEqual([
      "amount.max",
    ]);
  });

  it("P2-5 範囲「5〜450万円」は min=50000・max=4500000 の両方が一致", () => {
    expect(
      findUnsourcedFields(extraction({ min: 50_000, max: 4_500_000 }), "補助額は5〜450万円"),
    ).toEqual([]);
  });

  it("P2-5 全角チルダ「5～450万円」でも両端が一致", () => {
    expect(
      findUnsourcedFields(extraction({ min: 50_000, max: 4_500_000 }), "補助額は5～450万円"),
    ).toEqual([]);
  });

  it("本文中の条番号・日付の数字は金額の根拠に使えない", () => {
    // 「第3条」「令和6年度」の 3 や 6 は除外されるため、max:3 は外れる。
    expect(findUnsourcedFields(extraction({ max: 3 }), "第3条 令和6年度の運用")).toEqual([
      "amount.max",
    ]);
  });
});

describe("findUnsourcedFields — 締切日", () => {
  it("(b) ISO 日付が和暦「令和8年12月25日」と一致すると外れない", () => {
    expect(
      findUnsourcedFields(extraction({ date: "2026-12-25" }), "申請は令和8年12月25日まで"),
    ).toEqual([]);
  });

  it("西暦「2026年8月28日」表記と一致する", () => {
    expect(
      findUnsourcedFields(extraction({ date: "2026-08-28" }), "締切は2026年8月28日"),
    ).toEqual([]);
  });

  it("スラッシュ区切り「2026/8/28」表記と一致する", () => {
    expect(findUnsourcedFields(extraction({ date: "2026-08-28" }), "締切 2026/8/28")).toEqual([]);
  });

  it("P2-1 部分一致を禁止する: 本文「2026/8/28」に抽出「2026-08-02」は外れる", () => {
    // 候補「2026/8/2」が「2026/8/28」の部分文字列でも一致させない。
    expect(findUnsourcedFields(extraction({ date: "2026-08-02" }), "締切 2026/8/28")).toEqual([
      "applicationDeadline.date",
    ]);
  });

  it("P2-2 ゼロ埋め「2026年08月28日」でも抽出「2026-08-28」は根拠あり", () => {
    expect(findUnsourcedFields(extraction({ date: "2026-08-28" }), "締切は2026年08月28日")).toEqual(
      [],
    );
  });

  it("P2-2 和暦+空白「令和8年 8月28日」でも抽出「2026-08-28」は根拠あり", () => {
    expect(
      findUnsourcedFields(extraction({ date: "2026-08-28" }), "申請は令和8年 8月28日まで"),
    ).toEqual([]);
  });

  it("本文に無い日付は applicationDeadline.date として外れる", () => {
    expect(
      findUnsourcedFields(extraction({ date: "2026-12-25" }), "申請は令和8年12月1日まで"),
    ).toEqual(["applicationDeadline.date"]);
  });

  it("null の日付は照合対象外", () => {
    expect(findUnsourcedFields(extraction({ date: null }), "日付のない本文")).toEqual([]);
  });
});

describe("findUnsourcedFields — P1 ReDoS 耐性", () => {
  it("P1 32桁の悪意ある入力でも短時間で終わる (指数的バックトラッキングなし)", () => {
    const malicious = "1〜" + "9".repeat(32) + "円";
    const start = performance.now();
    const result = findUnsourcedFields(extraction({ max: 12345 }), malicious);
    const elapsedMs = performance.now() - start;
    // 旧実装は 2 秒超。線形化後は数ミリ秒で終わる。余裕をみて 1 秒を上限にする。
    expect(elapsedMs).toBeLessThan(1000);
    expect(result).toEqual(["amount.max"]);
  });

  it("P1 複数の悪意ある範囲が並んでも破綻しない", () => {
    const malicious = ("1〜" + "9".repeat(28) + "円 ").repeat(20);
    const start = performance.now();
    findUnsourcedFields(extraction({ max: 1 }), malicious);
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it.each([
    ["単位のあとの長い空白", "1億" + " ".repeat(30_000) + "2円"],
    ["数字のあとの長い空白", "1" + " ".repeat(30_000) + "円"],
    ["文字のあいだの長い空白", "a" + " ".repeat(30_000) + "x"],
  ])("%sでも空白の数に比例する時間で終わる", (_label, body) => {
    const start = performance.now();
    findUnsourcedFields(extraction({ max: 1 }), body);
    expect(performance.now() - start).toBeLessThan(300);
  });

  it("単位のあとの空白と単位の無い長い数字が続いても短時間で終わる", () => {
    // 単位のあとの先読み (数字のあとに単位が続くか) が失敗し続ける入力
    const malicious = ("1万 " + "9".repeat(40) + " ").repeat(200) + "1万 1万 ".repeat(200);
    const start = performance.now();
    findUnsourcedFields(extraction({ max: 1 }), malicious);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("findUnsourcedFields — P2 HTML の表示テキスト化", () => {
  it("P2 インラインタグで割れた「上限<span>100</span>万円」は 1,000,000 と一致", () => {
    expect(
      findUnsourcedFields(extraction({ max: 1_000_000 }), "上限<span>100</span>万円"),
    ).toEqual([]);
  });

  it("P2 数字を割るタグ「1<span>00</span>万円」も 1,000,000 と一致", () => {
    expect(
      findUnsourcedFields(extraction({ max: 1_000_000 }), "1<span>00</span>万円"),
    ).toEqual([]);
  });

  it("P2 属性値 data-id=\"999999\" は本文に数えない (捏造値は外れる)", () => {
    expect(
      findUnsourcedFields(extraction({ max: 999_999 }), '<div data-id="999999">上限100万円</div>'),
    ).toEqual(["amount.max"]);
  });

  it("P2 属性に紛れていても正しい 1,000,000 は一致する", () => {
    expect(
      findUnsourcedFields(extraction({ max: 1_000_000 }), '<div data-id="999999">上限100万円</div>'),
    ).toEqual([]);
  });

  it("P2 ブロック要素の境界は別々の数値として扱う (セル連結で捏造しない)", () => {
    // <td>5</td><td>450万円</td> を "5450万"(=54,500,000) に連結しない。
    const body = "<table><tr><td>5</td><td>450万円</td></tr></table>";
    expect(findUnsourcedFields(extraction({ max: 54_500_000 }), body)).toEqual(["amount.max"]);
    expect(findUnsourcedFields(extraction({ max: 4_500_000 }), body)).toEqual([]);
  });
});

describe("findUnsourcedFields — P2 範囲の共有単位・空白", () => {
  it("P2 「1〜2百万円」は下限 1,000,000・上限 2,000,000 の両方が一致", () => {
    expect(
      findUnsourcedFields(extraction({ min: 1_000_000, max: 2_000_000 }), "補助額は1〜2百万円"),
    ).toEqual([]);
  });

  it("P2 「1〜2百万円」で下限に末尾1字だけ当てた旧挙動の 10,000 は作られない", () => {
    expect(
      findUnsourcedFields(extraction({ min: 10_000 }), "補助額は1〜2百万円"),
    ).toEqual(["amount.min"]);
  });

  it("P2 数字と単位のあいだの空白「上限100 万円」も 1,000,000 と一致", () => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "上限100 万円")).toEqual([]);
  });

  it("P2 空白をまたいだ別々の数字「補助率1/2 100万円」は連結しない", () => {
    // 1,000,000 は一致、捏造の 2,100,000 相当は作られない。
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "補助率1/2 100万円")).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 21_000_000 }), "補助率1/2 100万円")).toEqual([
      "amount.max",
    ]);
  });
});

describe("findUnsourcedFields — 表のセルの境界をまたいで金額を続けない", () => {
  it("隣のセルの件数「<td>100万</td><td>2件</td>」を金額の続きにしない", () => {
    // 正しい 1,000,000 は根拠あり、連結した 1,000,002 は根拠なし（#75 の Codex P2）。
    const body = "<table><tr><td>100万</td><td>2件</td></tr></table>";
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 1_000_002 }), body)).toEqual(["amount.max"]);
  });

  it("金額が2つのセルに分かれた「<td>1億</td><td>2000万円</td>」を1つにまとめない", () => {
    const body = "<table><tr><td>1億</td><td>2000万円</td></tr></table>";
    expect(findUnsourcedFields(extraction({ min: 20_000_000, max: 100_000_000 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 120_000_000 }), body)).toEqual(["amount.max"]);
  });

  it("見出しの行と値の行の境界もまたがない", () => {
    const body = "<table><tr><th>上限額</th><td>500万円</td></tr><tr><td>30</td><td>件</td></tr></table>";
    expect(findUnsourcedFields(extraction({ max: 5_000_000 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 5_000_030 }), body)).toEqual(["amount.max"]);
  });

  it("素のテキストのタブ区切りと改行区切りでも隣の数字を続けない", () => {
    for (const body of ["上限100万\t2件", "上限100万\n2件", "上限100万\r\n2件"]) {
      expect(findUnsourcedFields(extraction({ max: 1_000_000 }), body)).toEqual([]);
      expect(findUnsourcedFields(extraction({ max: 1_000_002 }), body)).toEqual(["amount.max"]);
    }
  });

  it("範囲の共有単位を別のセルへ当てない「<td>5〜</td><td>450万円</td>」", () => {
    const body = "<table><tr><td>5〜</td><td>450万円</td></tr></table>";
    expect(findUnsourcedFields(extraction({ max: 4_500_000 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ min: 50_000 }), body)).toEqual(["amount.min"]);
  });

  it("単位のあとの空白に単位の無い数字が続く「上限100万 200件」は連結しない", () => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), "上限100万 200件")).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 1_000_200 }), "上限100万 200件")).toEqual(["amount.max"]);
  });
});

describe("findUnsourcedFields — 今まで通っていた金額の書き方を落とさない", () => {
  it.each([
    ["桁区切り", "上限1,000,000円", 1_000_000],
    ["桁区切り+万", "上限1,000万円", 10_000_000],
    ["4組の桁区切り", "上限1,000,000,000,000円", 1_000_000_000_000],
    ["和暦の日付のあとの金額", "令和8年4月1日から上限100万円", 1_000_000],
    ["条の番号のあとの金額", "第12条の2により上限100万円", 1_000_000],
    ["全角の数字と桁区切り", "上限１，０００万円", 10_000_000],
    ["全角の数字+億", "上限１億円", 100_000_000],
    ["小数+億", "上限1.5億円", 150_000_000],
    ["億と万の複合", "上限1億2000万円", 120_000_000],
    ["億と万のあいだの空白", "上限1億 2000万円", 120_000_000],
    ["全角の空白をはさんだ複合", "上限1億　2000万円", 120_000_000],
    ["数字と単位のあいだの空白", "上限 1,000 万円", 10_000_000],
    ["セルの中の金額", "<table><tr><td>上限額</td><td>1億2000万円</td></tr></table>", 120_000_000],
    ["インラインタグで割れた金額", "<td>上限<strong>1億</strong>2000万円</td>", 120_000_000],
  ])("%s「%s」は %i と一致する", (_label, body, value) => {
    expect(findUnsourcedFields(extraction({ max: value }), body)).toEqual([]);
  });

  it.each([
    ["共有単位の範囲", "補助額は5〜450万円", 50_000, 4_500_000],
    ["全角チルダの範囲", "補助額は５～４５０万円", 50_000, 4_500_000],
    ["両端に単位のある範囲", "補助額は50万円〜100万円", 500_000, 1_000_000],
    ["百万の共有単位", "補助額は1〜2百万円", 1_000_000, 2_000_000],
    ["空白入りの範囲", "補助額は 5 〜 450 万円", 50_000, 4_500_000],
  ])("%s「%s」は下限 %i と上限 %i の両方が一致する", (_label, body, min, max) => {
    expect(findUnsourcedFields(extraction({ min, max }), body)).toEqual([]);
  });
});

// 長い数字の並びで、除外の式 (和暦の日付、年月、条の番号) の照合が桁数の2乗の時間に
// なっていた (1万6000桁で約4秒、#86 の Codex 2周目の P2)。式が数字の並びの途中の
// 各位置から照合を始め、そのたびに並びの終わりまで読んでいたため。
// 時間は測らず、照合を始められる位置の数と、1回の照合が読む長さで確かめる。
describe("findUnsourcedFields — 長い数字の並びで照合の量が桁数に比例する", () => {
  /** s のどの位置から rx の照合が成り立つか (sticky にして各位置で試す)。 */
  function matchStarts(rx: RegExp, s: string): number[] {
    const sticky = new RegExp(rx.source, rx.flags.replace("g", "") + "y");
    const starts: number[] = [];
    for (let i = 0; i < s.length; i++) {
      sticky.lastIndex = i;
      if (sticky.test(s)) starts.push(i);
    }
    return starts;
  }

  /** 除外の式のうち、本文 s のどこかに当たる物だけ。 */
  function exclusionsHitting(s: string): RegExp[] {
    return groundingPatternsForTest().exclusions.filter((rx) => matchStarts(rx, s).length > 0);
  }

  it.each([
    ["和暦の日付", (n: number) => "令和" + "1".repeat(n) + "年4月5日"],
    ["年月日", (n: number) => "1".repeat(n) + "年4月5日"],
    ["月日", (n: number) => "1".repeat(n) + "月5日"],
    ["年月", (n: number) => "1".repeat(n) + "年4月"],
    ["年度", (n: number) => "1".repeat(n) + "年度"],
    ["条の番号", (n: number) => "1".repeat(n) + "条"],
    ["第何条", (n: number) => "第" + "1".repeat(n) + "条"],
  ])("%s: 数字の並びの途中からは照合を始めない (始められる位置の数が桁数で増えない)", (_label, body) => {
    const rxs = exclusionsHitting(body(20));
    expect(rxs.length).toBeGreaterThan(0);
    for (const rx of rxs) {
      // 桁数を倍、4倍にしても、照合を始められる位置の数は変わらない。
      // 直す前は、並びの途中の全ての位置から始められた (桁数に比例して増えた)。
      const counts = [20, 40, 80].map((n) => matchStarts(rx, body(n)).length);
      expect(counts, rx.source).toEqual([counts[0], counts[0], counts[0]]);
    }
  });

  it("カンマ区切りの長い数字で、数の先頭以外から始まる照合は読む長さが決まっている", () => {
    const { amount, number, range } = groundingPatternsForTest();
    const readFrom = (rx: RegExp, s: string, i: number) => {
      const sticky = new RegExp(rx.source, "y");
      sticky.lastIndex = i;
      return sticky.exec(s)![0].length;
    };
    for (const k of [50, 100, 200]) {
      const s = "1" + ",000".repeat(k) + "万";
      for (const rx of [amount, number]) {
        const starts = matchStarts(rx, s);
        // 数の先頭からは全体を1回で読む
        expect(starts[0]).toBe(0);
        expect(readFrom(rx, s, 0)).toBe(s.length - (rx === number ? 1 : 0));
        // それ以外の位置から始まる照合は、組の数 k によらず数文字しか読まない。
        // 直す前は途中の各組から終わりまで読み、位置の数も読む長さも k に比例した。
        const others = starts.slice(1);
        expect(others.length).toBeLessThanOrEqual(4);
        for (const i of others) expect(readFrom(rx, s, i)).toBeLessThanOrEqual(13 + 1);
      }
      const r = "1" + ",000".repeat(k) + "~5万";
      const rangeStarts = matchStarts(range, r);
      // 範囲は数の先頭から全体で当たる (0件で素通りしない)。ほかの位置は数文字だけ読む。
      expect(rangeStarts[0]).toBe(0);
      expect(readFrom(range, r, 0)).toBe(r.length);
      expect(rangeStarts.length).toBeLessThanOrEqual(4);
      for (const i of rangeStarts.slice(1)) expect(readFrom(range, r, i)).toBeLessThanOrEqual(13 + 4);
    }
  });

  it.each([
    ["長い数字のあとの年度", "1".repeat(3000) + "年度 上限100万円"],
    ["長い数字のあとの条", "第" + "1".repeat(3000) + "条 上限100万円"],
    ["長い数字のあとの年月日", "1".repeat(3000) + "年4月5日 上限100万円"],
  ])("%s: 除外のあとも金額の照合は変わらない", (_label, body) => {
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 2_000_000 }), body)).toEqual(["amount.max"]);
  });
});

// #90 の Codex 1周目の指摘
describe("findUnsourcedFields — 長い金額を分けて拾わない", () => {
  it.each([
    ["5組の桁区切り", "上限1,000,000,000,000,001円", 1_000_000_000_000_001],
    ["ゼロ埋めの桁区切り", "上限0,000,000,001,000,000円", 1_000_000],
  ])("%sの金額を1つの数として照合する", (_label, body, value) => {
    expect(findUnsourcedFields(extraction({ max: value }), body)).toEqual([]);
  });

  it.each([
    ["5組の桁区切りの先頭", "上限1,000,000,000,000,001円", 1_000_000_000_000],
    ["5組の桁区切りの末尾", "上限1,000,000,000,000,001円", 1],
    ["ゼロ埋めの途中", "上限0,000,000,001,000,000円", 1_000],
    ["範囲の左の長い数の末尾", "2,000,000,000,000,123〜5万", 2123],
  ])("%sを別の金額として拾わない", (_label, body, value) => {
    expect(findUnsourcedFields(extraction({ max: value }), body)).toEqual(["amount.max"]);
  });
});

describe("findUnsourcedFields — 空白と和単位の列の読み直し", () => {
  it("除外の式に、省略できる語をはさんだ2つの空白 (\\s*X?\\s*) が無い", () => {
    // 同じ空白の列の分け方を試し直し、長い空白で照合の時間が2乗になる形
    for (const rx of groundingPatternsForTest().exclusions) {
      expect(rx.source, rx.source).not.toMatch(/\\s\*[^\\()|]{1,2}\?\\s\*/);
    }
  });

  it.each([
    ["別表", "別表 第3"],
    ["別表の空白なし", "別表3"],
    ["附則", "附則第12"],
  ])("%s の番号は今までどおり消す", (_label, prefix) => {
    expect(findUnsourcedFields(extraction({ max: 12 }), prefix.replace(/\d+/, "12"))).toEqual(["amount.max"]);
  });

  it("末尾の単位の列は末尾から1回だけ読む", () => {
    const { trailingUnits } = groundingPatternsForTest();
    expect(trailingUnits("450万")).toBe("万");
    expect(trailingUnits("2百万")).toBe("百万");
    expect(trailingUnits("十十十1")).toBe("");
    expect(trailingUnits("1" + "十".repeat(5))).toBe("十".repeat(5));
  });
});

// #90 の Codex 2周目の指摘
describe("findUnsourcedFields — 長い数の後ろの単位と、桁区切りでないカンマ", () => {
  it("14桁のゼロ埋めの数のあとの単位は、数と一緒に換算する", () => {
    const body = "上限00000000000002 百万円";
    expect(findUnsourcedFields(extraction({ max: 2_000_000 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 1_000_000 }), body)).toEqual(["amount.max"]);
  });

  it("桁区切りに当たらないカンマのあとの数「定額1,2円」の2を拾う", () => {
    expect(findUnsourcedFields(extraction({ max: 2 }), "定額1,2円")).toEqual([]);
  });

  it("読点の代わりのカンマのあとの金額「A,1万円」を拾う", () => {
    expect(findUnsourcedFields(extraction({ max: 10_000 }), "A,1万円")).toEqual([]);
  });
});
