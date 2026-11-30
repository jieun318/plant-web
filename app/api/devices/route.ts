import { NextRequest, NextResponse } from "next/server";
import { isDeviceOnline, watchDevices } from "@/lib/capture";
import { getUserId, supabaseServer } from "@/lib/supabase-server";
import type { DeviceOption } from "@/types";

type Row = {
  id: string;
  name: string;
  plant_id: string;
  last_seen_at: string | null;
  plants: { species: string; nickname: string | null } | { species: string; nickname: string | null }[] | null;
};

/** 내 기기 목록 */
async function myDevices(userId: string): Promise<(DeviceOption & { plantId: string })[]> {
  const { data, error } = await supabaseServer
    .from("devices")
    .select("id, name, plant_id, last_seen_at, plants(species, nickname)")
    .eq("user_id", userId)
    .order("created_at")
    .returns<Row[]>();

  if (error) throw error;

  const now = Date.now();
  return (data ?? []).map((row) => {
    const plant = Array.isArray(row.plants) ? row.plants[0] : row.plants;
    return {
      id: row.id,
      name: row.name,
      plantId: row.plant_id,
      plantName: plant ? plant.nickname || plant.species : null,
      online: isDeviceOnline(row.last_seen_at, now),
    };
  });
}

const toOption = ({ id, name, plantName, online }: DeviceOption): DeviceOption => ({
  id,
  name,
  plantName,
  online,
});

/**
 * POST /api/devices — "지금 이 화면을 보고 있어요". 기기를 빠른 모드(2초마다 확인)로 둔다
 * body: { plantId?: string }  식물 페이지면 그 식물의 기기만, 없으면(등록 화면) 내 기기 전부
 * 응답: DeviceOption[]  — 등록 화면이 버튼을 기기로 찍을지 정할 때 쓴다
 *
 * 웹이 15초마다 부른다. 끊기면 45초 뒤 빠른 모드가 꺼진다 (lib/capture.ts).
 */
export async function POST(req: NextRequest) {
  try {
    const userId = await getUserId(req);
    if (!userId) {
      return NextResponse.json({ error: "사용자를 확인하지 못했습니다." }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const plantId = typeof body.plantId === "string" ? body.plantId : null;

    const all = await myDevices(userId);
    const targets = plantId ? all.filter((d) => d.plantId === plantId) : all;
    await watchDevices(targets.map((d) => d.id));

    return NextResponse.json(targets.map(toOption));
  } catch (e) {
    console.error("[devices:watch]", e);
    return NextResponse.json({ error: "기기를 불러오지 못했습니다." }, { status: 500 });
  }
}
