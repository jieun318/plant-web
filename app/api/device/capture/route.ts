import { NextRequest, NextResponse } from "next/server";
import { deviceCaptureStatus } from "@/lib/capture";
import { authenticateDevice } from "@/lib/device";

/**
 * GET /api/device/capture — 기기가 "지금 찍어 달라는 요청이 있나요?" 하고 묻는다
 *
 * Authorization: Bearer <기기 토큰>
 * 응답: { capture, fast, ageMs }
 *   capture  찍어야 할 요청이 있다. 찍어서 /api/device/snapshots 로 올리면 요청이 지워진다
 *   fast     누가 등록 화면·식물 페이지를 보고 있다. 2초마다 묻고 카메라를 켜 둔다
 *   ageMs    요청이 남은 지 몇 ms 됐는지 (파이 로그용)
 *
 * 파이가 평소 10초, 빠른 모드 2초마다 부른다.
 * 부를 때마다 기기의 last_seen_at 이 갱신되므로, 웹은 이것으로 기기가 켜져 있는지 안다.
 */
export async function GET(req: NextRequest) {
  try {
    const device = await authenticateDevice(req);
    if (!device) {
      return NextResponse.json({ error: "기기를 확인하지 못했습니다." }, { status: 401 });
    }

    return NextResponse.json(await deviceCaptureStatus(device.id));
  } catch (e) {
    console.error("[device:capture]", e);
    return NextResponse.json({ capture: false, fast: false, ageMs: null }, { status: 500 });
  }
}
