import { describe, it, expect } from "vitest";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { validateEnv } from "@/lib/env";
import { signupSchema, loginSchema } from "@/lib/validation/auth";
import { contentFormSchema } from "@/lib/validation/content";
import { membershipPlanFormSchema } from "@/lib/validation/membership-plan";
import { projectFormSchema } from "@/lib/validation/project-form";
import { projectBasicInfoSchema } from "@/app/(builder)/projects/new/basic-info";
import { zodIssuesToFieldErrors, summarizeIssues } from "@/lib/forms/errors";

/**
 * Zod 3 から 4 へ上げたときに変わりうる所を固定する試験。
 *
 * - required_error は Zod 4 で無くなり、error 関数に置き換えた（lib/env.ts）。
 *   値が無いときだけ「〜 is required」を出し、それ以外は Zod の既定の文言に任せる。
 * - 画面やAPIの応答に出す日本語の文言は、スキーマに書いた文言のまま出ること。
 * - .optional().default(...) は Zod 4 でも未指定のときに既定値を入れること。
 * - @hookform/resolvers 5 の zodResolver が、項目ごとの文言をフォームに渡すこと。
 */

const coreEnv = {
  NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.co",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-key",
  NEXT_PUBLIC_APP_URL: "https://app.example.com",
  NODE_ENV: "development",
};

describe("lib/env.ts の必須の環境変数の文言", () => {
  for (const key of [
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "NEXT_PUBLIC_APP_URL",
  ] as const) {
    it(`${key} が無いときは「${key} is required」を出す`, () => {
      const env: Record<string, string | undefined> = { ...coreEnv };
      delete env[key];
      expect(() => validateEnv(env as NodeJS.ProcessEnv)).toThrow(
        new RegExp(`${key}: ${key} is required`)
      );
    });
  }

  it("URL の形でないときは URL の文言を出す", () => {
    expect(() =>
      validateEnv({ ...coreEnv, NEXT_PUBLIC_APP_URL: "not a url" } as NodeJS.ProcessEnv)
    ).toThrow(/NEXT_PUBLIC_APP_URL must be a valid URL/);
  });
});

describe("API の入力検証で返す文言", () => {
  it("signup の各項目は、スキーマに書いた日本語の文言を返す", () => {
    const result = signupSchema.safeParse({
      email: "not-an-email",
      password: "short",
      displayName: "",
      tenantName: "",
    });
    expect(result.success).toBe(false);
    expect(zodIssuesToFieldErrors(result.error!.issues)).toEqual({
      email: "正しいメールアドレスを入力してください",
      password: "パスワードは8文字以上にしてください",
      displayName: "表示名を入力してください",
      tenantName: "テナント名を入力してください",
    });
  });

  it("login の issues は path と message を持つ（API の応答の形）", () => {
    const result = loginSchema.safeParse({ email: "a@example.com", password: "x" });
    expect(result.success).toBe(false);
    const issue = result.error!.issues[0];
    expect(issue.path).toEqual(["password"]);
    expect(issue.message).toBe("パスワードは8文字以上にしてください");
  });

  it("content の未指定の項目に既定値が入る", () => {
    const result = contentFormSchema.parse({ title: "タイトル" });
    expect(result).toEqual({
      title: "タイトル",
      body: "",
      content_type: "article",
      visibility: "members",
      published: false,
    });
  });

  it("membership plan の未指定の項目に既定値が入る", () => {
    const result = membershipPlanFormSchema.parse({ name: "プラン" });
    expect(result).toEqual({ name: "プラン", description: "", status: "active" });
  });

  it("project の参考サービスと備考は、未指定なら空文字になる", () => {
    const result = projectFormSchema.safeParse({
      name: "サービス",
      summary: "十文字以上のサービス概要です",
      targetUsers: "一般ユーザー",
      problemToSolve: "課題を解決したい",
      brandTone: "modern",
      templateKey: "custom",
      requiredFeatures: ["a"],
      managedData: ["b"],
      endUserCreatedData: [],
      roles: ["owner"],
      billingModel: "none",
      affiliateEnabled: false,
      visibilityRule: "公開",
      mvpScope: ["c"],
      excludedInitialScope: [],
      stackPreference: "next",
      priority: "low",
    });
    expect(result.success).toBe(true);
    expect(result.data!.referenceServices).toBe("");
    expect(result.data!.notes).toBe("");
  });
});

describe("新規プロジェクトの画面に出す文言", () => {
  it("基本情報の各項目に、スキーマの日本語の文言がそのまま出る", async () => {
    const resolver = zodResolver(projectBasicInfoSchema);
    const result = await resolver(
      { name: "a", summary: "短い", targetUsers: "abc" },
      undefined,
      { fields: {}, shouldUseNativeValidation: false } as any
    );
    expect(result.errors.name?.message).toBe("サービス名は2文字以上で入力してください");
    expect(result.errors.summary?.message).toBe("サービス概要を入力してください");
    expect(result.errors.targetUsers?.message).toBe(
      "5文字以上で入力するか、空欄のままにしてください"
    );
  });

  it("ターゲットユーザーは空欄なら通り、送る値は空文字になる", async () => {
    const resolver = zodResolver(projectBasicInfoSchema);
    const result = await resolver(
      { name: "サービス", summary: "十文字以上のサービス概要です" } as any,
      undefined,
      { fields: {}, shouldUseNativeValidation: false } as any
    );
    expect(result.errors).toEqual({});
    expect(result.values).toEqual({
      name: "サービス",
      summary: "十文字以上のサービス概要です",
      targetUsers: "",
    });
  });

  it("画面の上にまとめて出す文言は、issues の message を / でつなぐ", () => {
    const result = z
      .object({ a: z.string().min(1, "一つ目"), b: z.string().min(1, "二つ目") })
      .safeParse({ a: "", b: "" });
    expect(summarizeIssues(result.error!.issues)).toBe("一つ目 / 二つ目");
  });
});
