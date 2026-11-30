import { NextRequest, NextResponse } from "next/server";
import { ackedSince, isDeviceOnline, requestCapture } from "@/lib/capture";
import { getUserId, supabaseServer } from "@/lib/supabase-server";

const UNAUTHORIZED = NextResponse.json(
  { error: "사용자를 확인하지 못했습니다." },
  { status: 401 }
);

async function ownsPlant(id: string, userId: string): Promise<boolean> {
  const { data } = await supabaseServer
    .from("plants")
    .select("id")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();

  return Boolean(data);
}

/**
 * POST /api/plants/[id]/capture — 이 식물의 기기에 "지금 찍어 주세요" 요청을 남긴다
 *
 * 응답 status
 *   requested  요청을 남겼다. requestedAt 이후에 올라온 사진을 기다리면 된다
 *   offline    기기가 꺼져 있다. 기다리지 않고 마지막 사진으로 진단한다
 *   no-device  연결된 기기가 없다
 */
export async function POST(req: NextRequest, ctx: RouteContext<"/api/plants/[id]/capture">) {
  try {
    const userId = await getUserId(req);
    if (!userId) return UNAUTHORIZED;

    const { id } = await ctx.params;
    if (!(await ownsPlant(id, userId))) {
      return NextResponse.json({ error: "없는 식물입니다." }, { status: 404 });
    }

    const { data: device } = await supabaseServer
      .from("devices")
      .select("id, last_seen_at")
      .eq("plant_id", id)
      .maybeSingle<{ id: string; last_seen_at: string | null }>();

    if (!device) return NextResponse.json({ status: "no-device" });

    // 꺼진 기기에 요청을 남기면 나중에 켜졌을 때 쓸모없는 사진을 찍는다
    if (!isDeviceOnline(device.last_seen_at)) {
      return NextResponse.json({ status: "offline" });
    }

    // 요청보다 먼저 시각을 잡는다. 이 시각 이후에 들어온 사진만 새 사진으로 본다
    const requestedAt = new Date().toISOString();
    await requestCapture(device.id);

    return NextResponse.json({ status: "requested", requestedAt });
  } catch (e) {
    console.error("[capture:request]", e);
    return NextResponse.json({ error: "촬영을 요청하지 못했습니다." }, { status: 500 });
  }
}

/**
 * GET /api/plants/[id]/capture?since=<ISO> — 그 시각 이후에 새 사진이 올라왔는지
 * 응답: { ready, stage }  stage: sent 요청 전달됨 / shooting 기기가 찍는 중 / ready 사진 옴
 */
export async function GET(req: NextRequest, ctx: RouteContext<"/api/plants/[id]/capture">) {
  try {
    const userId = await getUserId(req);
    if (!userId) return UNAUTHORIZED;

    const { id } = await ctx.params;
    const since = new Date(req.nextUrl.searchParams.get("since") ?? "");
    if (Number.isNaN(since.getTime())) {
      return NextResponse.json({ error: "since 가 올바르지 않습니다." }, { status: 400 });
    }

    if (!(await ownsPlant(id, userId))) {
      return NextResponse.json({ error: "없는 식물입니다." }, { status: 404 });
    }

    // captured_at 은 파이 시계라 어긋날 수 있다. 서버 시각인 created_at 으로 비교한다
    const [{ data: shot }, { data: device }] = await Promise.all([
      supabaseServer
        .from("plant_snapshots")
        .select("id")
        .eq("plant_id", id)
        .gte("created_at", since.toISOString())
        .limit(1)
        .maybeSingle(),
      supabaseServer.from("devices").select("id").eq("plant_id", id).maybeSingle(),
    ]);

    if (shot) return NextResponse.json({ ready: true, stage: "ready" });

    // 파이가 요청을 알아챘으면 "촬영 중", 아니면 "요청 전달됨"
    const acked = device ? await ackedSince(device.id, since.getTime()) : false;
    return NextResponse.json({ ready: false, stage: acked ? "shooting" : "sent" });
  } catch (e) {
    console.error("[capture:status]", e);
    return NextResponse.json({ error: "확인하지 못했습니다." }, { status: 500 });
  }
}
