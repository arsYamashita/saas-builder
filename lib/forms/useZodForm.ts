"use client";

import { useForm, type FieldValues, type UseFormProps, type UseFormReturn } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";

/**
 * Canonical react-hook-form + Zod integration for this codebase.
 *
 * Wires a Zod schema — the same schema `lib/validation/*` already exports
 * and that the corresponding API route re-parses server-side — into
 * `react-hook-form` via `@hookform/resolvers/zod`. The schema is the single
 * source of truth for validation rules and error messages on both sides of
 * the wire; this hook is the only place that should call `zodResolver`.
 *
 * ```ts
 * const form = useZodForm(loginSchema, { defaultValues: { email: "", password: "" } });
 * const onSubmit = form.handleSubmit(async (values) => { ... });
 * ```
 *
 * Defaults to `mode: "onBlur"` / `reValidateMode: "onChange"` (validate once
 * a field is left, then live-update while the user fixes it). Callers can
 * override either via `options`.
 */
export function useZodForm<TInput extends FieldValues, TOutput extends FieldValues>(
  schema: z.ZodType<TOutput, TInput>,
  options?: Omit<UseFormProps<TInput, any, TOutput>, "resolver">
): UseFormReturn<TInput, any, TOutput> {
  // Zod 4 と @hookform/resolvers 5 では、フォームが持つ値はスキーマの入力の型、
  // handleSubmit に渡る値は検証後の出力の型になる。
  return useForm<TInput, any, TOutput>({
    resolver: zodResolver(schema),
    mode: "onBlur",
    reValidateMode: "onChange",
    ...options,
  });
}
