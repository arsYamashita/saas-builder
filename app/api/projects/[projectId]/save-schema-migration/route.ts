import { NextRequest, NextResponse } from "next/server";
import { getLatestImplementationRun } from "@/lib/db/latest-run";
import { getLatestBlueprintByProjectId } from "@/lib/db/blueprints";
import { saveGeneratedFile } from "@/lib/db/generated-files";
import { requireProjectAccess } from "@/lib/auth/current-user";

type Props = {
  params: Promise<{ projectId: string }>;
};

function buildMigrationFilePath(projectId: string) {
  const timestamp = new Date()
    .toISOString()
    // 文字の集合をハイフンから書き始めると、Tailwind がこの正規表現を
    // 任意プロパティのクラスと読み違え、Next 16 の CSS 解析がビルドで落ちる。
    // 同じ文字の集合を、ピリオドから始まる順で書いている。
    .replace(/[.:TZ-]/g, "")
    .slice(0, 14);

  return `supabase/migrations/${timestamp}_${projectId.slice(0, 8)}_generated_schema.sql`;
}

export async function POST(_req: NextRequest, { params }: Props) {
  try {
    const { projectId } = await params;
    await requireProjectAccess(projectId);

    const latestSchemaRun = await getLatestImplementationRun(
      projectId,
      "schema_sql"
    );
    const latestBlueprint = await getLatestBlueprintByProjectId(projectId);

    const saved = await saveGeneratedFile({
      projectId,
      blueprintId: latestBlueprint.id,
      sourceRunId: latestSchemaRun.id,
      fileCategory: "migration",
      filePath: buildMigrationFilePath(projectId),
      language: "sql",
      title: "Generated schema migration",
      description:
        "Auto-saved migration candidate from latest schema_sql run",
      contentText: latestSchemaRun.output_text,
      source: "claude",
    });

    return NextResponse.json({ file: saved });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unknown server error";

    if (message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (message === "Not found") return NextResponse.json({ error: "Project not found" }, { status: 404 });
    return NextResponse.json(
      { error: "Failed to save schema migration" },
      { status: 500 }
    );
  }
}
