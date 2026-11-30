import { NextRequest, NextResponse } from "next/server";
import { isDeviceOnline } from "@/lib/capture";
import { getUserId, supabaseServer } from "@/lib/supabase-server";
import type { DeviceOption } from "@/types";

type Row = {
  id: string;
  name: string;
  last_seen_at: string | null;
  plants: { species: string; nickname: string | null } | { species: string; nickname: string | null }[] | null;
};

/**
 * GET /api/devices — 내 기기 목록. 식물 추가 1단계의 "기기 카메라로 찍기" 가 쓴다
 * 응답: DeviceOption[]
 */
export async function GET(req: NextRequest) {
  try {
    const userId = await getUserId(req);
    if (!userId) {
      return NextResponse.json({ error: "사용자를 확인하지 못했습니다." }, { status: 401 });
    }

    const { data, error } = await supabaseServer
      .from("devices")
      .select("id, name, last_seen_at, plants(species, nickname)")
      .eq("user_id", userId)
      .order("created_at")
      .returns<Row[]>();

    if (error) {
      console.error("[devices]", error.code, error.message);
      return NextResponse.json({ error: "기기를 불러오지 못했습니다." }, { status: 500 });
    }

    const now = Date.now();
    const devices: DeviceOption[] = (data ?? []).map((row) => {
      const plant = Array.isArray(row.plants) ? row.plants[0] : row.plants;
      return {
        id: row.id,
        name: row.name,
        plantName: plant ? plant.nickname || plant.species : null,
        online: isDeviceOnline(row.last_seen_at, now),
      };
    });

    return NextResponse.json(devices);
  } catch (e) {
    console.error("[devices]", e);
    return NextResponse.json({ error: "기기를 불러오지 못했습니다." }, { status: 500 });
  }
}
