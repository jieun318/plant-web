import { NextRequest, NextResponse } from "next/server";
import {
  isDeviceOnline,
  isRequestId,
  registerStage,
  requestRegisterCapture,
  takeRegisterPhoto,
} from "@/lib/capture";
import { getUserId, supabaseServer } from "@/lib/supabase-server";

// 식물 추가 1단계의 "기기 카메라로 찍기".
// 진단 버튼(/api/plants/[id]/capture)과 같은 요청 방식이지만, 찍은 사진은 그 기기에 연결된
// 식물의 관찰 사진으로 남지 않는다. 새로 등록할 식물의 판별에만 쓴다 (lib/capture.ts).

const UNAUTHORIZED = NextResponse.json(
  { error: "사용자를 확인하지 못했습니다." },
  { status: 401 }
);

/** 내 기기인지 확인한다. 남의 기기에 촬영을 요청하거나 남의 사진을 가져갈 수 없다 */
async function myDevice(deviceId: string, userId: string) {
  const { data } = await supabaseServer
    .from("devices")
    .select("id, last_seen_at")
    .eq("id", deviceId)
    .eq("user_id", userId)
    .maybeSingle<{ id: string; last_seen_at: string | null }>();

  return data;
}

/**
 * POST /api/devices/[deviceId]/capture — 등록용 사진을 지금 찍어 달라고 요청한다
 * 응답: { status: "requested", requestId } | { status: "offline" }
 */
export async function POST(
  req: NextRequest,
  ctx: RouteContext<"/api/devices/[deviceId]/capture">
) {
  try {
    const userId = await getUserId(req);
    if (!userId) return UNAUTHORIZED;

    const { deviceId } = await ctx.params;
    const device = await myDevice(deviceId, userId);
    if (!device) {
      return NextResponse.json({ error: "없는 기기입니다." }, { status: 404 });
    }

    if (!isDeviceOnline(device.last_seen_at)) {
      return NextResponse.json({ status: "offline" });
    }

    const requestId = await requestRegisterCapture(device.id);
    return NextResponse.json({ status: "requested", requestId });
  } catch (e) {
    console.error("[devices:capture]", e);
    return NextResponse.json({ error: "촬영을 요청하지 못했습니다." }, { status: 500 });
  }
}

/**
 * GET /api/devices/[deviceId]/capture?request=<요청 id> — 찍은 사진을 가져간다
 * 왔으면 사진 그대로 (200, image/*). 한 번 가져가면 서버에서 지워진다.
 * 아직이면 202 { stage }  sent 요청 전달됨 / shooting 기기가 알아채고 찍는 중
 */
export async function GET(
  req: NextRequest,
  ctx: RouteContext<"/api/devices/[deviceId]/capture">
) {
  try {
    const userId = await getUserId(req);
    if (!userId) return UNAUTHORIZED;

    const { deviceId } = await ctx.params;
    const requestId = req.nextUrl.searchParams.get("request");
    if (!isRequestId(requestId)) {
      return NextResponse.json({ error: "요청을 알 수 없습니다." }, { status: 400 });
    }

    if (!(await myDevice(deviceId, userId))) {
      return NextResponse.json({ error: "없는 기기입니다." }, { status: 404 });
    }

    const photo = await takeRegisterPhoto(deviceId, requestId);
    if (!photo) {
      // 요청이 사라졌는데 사진도 없으면 업로드가 막 끝나는 중이다. 촬영 중으로 둔다
      const stage = (await registerStage(deviceId, requestId)) ?? "shooting";
      return NextResponse.json({ stage }, { status: 202, headers: { "Cache-Control": "no-store" } });
    }

    return new NextResponse(photo, {
      headers: {
        "Content-Type": photo.type || "image/jpeg",
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    console.error("[devices:capture:take]", e);
    return NextResponse.json({ error: "사진을 가져오지 못했습니다." }, { status: 500 });
  }
}
