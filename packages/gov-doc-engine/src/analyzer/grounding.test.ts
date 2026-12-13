import { describe, it, expect } from "vitest";
import { exclusionPatternsForTest, findUnsourcedFields } from "./grounding";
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

// 長い数字の並びで、除外の式 (和暦の日付、年月、月日、年度、条の番号) の照合が桁数の
// 2乗の時間になっていた (1万6000桁で約3秒、#86 の Codex 2周目の P2)。式が数字の並びの
// 途中の各位置から照合を始め、そのたびに並びの終わりまで読んでいたため。
// 時間は測らず、照合を始められる位置の数で確かめる。
describe("findUnsourcedFields — 長い数字の並びで除外の照合が桁数に比例する", () => {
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

  // 番号は除外の式の並び順 (0 から)。年月日の本文には月日の式も当たるので、
  // 当たる式を拾うのではなく、確かめる式を名指しする。
  it.each([
    ["和暦の日付", 0, (n: number) => "令和" + "1".repeat(n) + "年4月5日"],
    ["年月日", 0, (n: number) => "1".repeat(n) + "年4月5日"],
    ["月日", 1, (n: number) => "1".repeat(n) + "月5日"],
    ["年月", 3, (n: number) => "1".repeat(n) + "年4月"],
    ["年度", 6, (n: number) => "1".repeat(n) + "年度"],
    ["条の番号", 8, (n: number) => "1".repeat(n) + "条"],
    ["第何条", 8, (n: number) => "第" + "1".repeat(n) + "条"],
  ])("%s: 数字の並びの途中からは照合を始めない", (_label, index, body) => {
    const rx = exclusionPatternsForTest()[index];
    // 桁数を倍、4倍にしても、照合を始められる位置は変わらない (並びの先頭と、
    // 元号や「第」の位置だけ)。直す前は、並びの途中の全ての位置から始められた。
    const starts = [20, 40, 80].map((n) => matchStarts(rx, body(n)));
    expect(starts[0].length, rx.source).toBeGreaterThan(0);
    expect(starts[0].length, rx.source).toBeLessThanOrEqual(2);
    expect(starts, rx.source).toEqual([starts[0], starts[0], starts[0]]);
  });

  it("省略できる語をはさんだ2つの空白 (\\s*X?\\s*) が除外の式に無い", () => {
    // 同じ空白の列の分け方を試し直し、長い空白で照合の時間が2乗になる形
    for (const rx of exclusionPatternsForTest()) {
      expect(rx.source, rx.source).not.toMatch(/\\s\*[^\\()|]{1,2}\?\\s\*/);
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

// 除外の式を直す前と後で、本文から消す範囲が変わらないことを確かめる。
// 直す前の式をここに写し、同じ順に当てた結果の文字列を比べる。
describe("findUnsourcedFields — 除外の式を直す前と同じ範囲を消す", () => {
  const DUR = String.raw`(?!間|以内|以上|未満|超|以下)`;
  const BEFORE = [
    String.raw`(?=[令平昭西\d])(?:令和|平成|昭和|西暦)?\s*\d+\s*年\s*\d+\s*月\s*\d+\s*日`,
    String.raw`\d+\s*月\s*\d+\s*日`,
    String.raw`\d{4}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{1,2}`,
    String.raw`(?=[令平昭西\d])(?:令和|平成|昭和|西暦)?\s*\d+\s*年\s*\d+\s*月` + DUR,
    String.raw`(?:令和|平成|昭和|西暦)\s*\d+\s*年度?`,
    String.raw`\d{4}\s*年度?` + DUR,
    String.raw`\d+\s*年度`,
    String.raw`\d{1,2}\s*月` + DUR,
    String.raw`(?=[第\d])第?\s*\d+\s*(?:条|項|号|章|節|款)(?:の\d+)*`,
    String.raw`第\s*\d+\s*表`,
    String.raw`(?:別表|附則)\s*第?\s*\d+`,
    String.raw`§\s*\d+(?:\.\d+)*`,
    String.raw`(?<![\d.])\d+(?:\.\d+){2,}(?!\d)`,
  ].map((s) => new RegExp(s, "g"));

  const strip = (rxs: RegExp[], s: string) => rxs.reduce((t, rx) => t.replace(rx, " "), s);

  it("式の数と順番は直す前と同じ", () => {
    expect(exclusionPatternsForTest().length).toBe(BEFORE.length);
  });

  it("短い部品を並べた5万通りの本文で、消したあとの文字列が直す前と同じ", () => {
    const parts = [
      "1", "12", "2026", "0", "05", " ", "  ", "\n", "\t", "年", "月", "日", "度", "年度", "間",
      "以内", "令和", "平成", "西暦", "第", "条", "項", "の", "表", "別表", "附則", "§", ".", ",",
      "万", "億", "円", "〜", "-", "/", "上限", "A",
    ];
    // 再現できるように種を固定した擬似乱数 (32ビットの整数で計算する mulberry32)
    let seed = 20261213;
    const rand = (n: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const after = exclusionPatternsForTest();
    const seen = new Set<string>();
    for (let c = 0; c < 50_000; c++) {
      const len = 1 + rand(12);
      let s = "";
      for (let k = 0; k < len; k++) s += parts[rand(parts.length)];
      seen.add(s);
      expect(strip(after, s), JSON.stringify(s)).toBe(strip(BEFORE, s));
    }
    // 同じ本文ばかりを試していないこと
    expect(seen.size).toBeGreaterThan(40_000);
  });

  it.each([
    "令和8年4月1日から上限100万円",
    "第12条の2により上限100万円",
    "別表 第3 上限100万円",
    "附則第12条",
    "123令和 8年4月1日",
    "第 1 条 2026年度 12月31日",
    "45 年度 6年 7月以内",
    "第1年度\t2条",
    "令和\n8年4月1日",
    "12345678901234567890条の1の2の3",
  ])("「%s」で消したあとの文字列が直す前と同じ", (s) => {
    expect(strip(exclusionPatternsForTest(), s)).toBe(strip(BEFORE, s));
  });

  it("全角の数字は正規化したあとで、直す前と同じ範囲を消す", () => {
    const s = "第１年度\t２条 令和８年４月１日".normalize("NFKC");
    expect(strip(exclusionPatternsForTest(), s)).toBe(strip(BEFORE, s));
    expect(findUnsourcedFields(extraction({ max: 2 }), "第１年度\t２条")).toEqual(["amount.max"]);
  });
});

// #90 で金額の式を直したときに反例になった書き方。この PR は金額の式を変えないので、
// main と同じ結果のままになる。
describe("findUnsourcedFields — 金額の式は main のまま", () => {
  it("「上限00000000000001,234万円」は今までどおり 1234万円として照合する", () => {
    const body = "上限00000000000001,234万円";
    expect(findUnsourcedFields(extraction({ max: 12_340_000 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 2_340_000 }), body)).toEqual(["amount.max"]);
  });

  it("「利率1.5,200,500円」は今までどおり 200500 を拾い、500 は拾わない", () => {
    const body = "利率1.5,200,500円";
    expect(findUnsourcedFields(extraction({ max: 200_500 }), body)).toEqual([]);
    expect(findUnsourcedFields(extraction({ max: 500 }), body)).toEqual(["amount.max"]);
  });
});
