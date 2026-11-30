import { NextRequest, NextResponse } from "next/server";
import { hasPendingCapture } from "@/lib/capture";
import { authenticateDevice } from "@/lib/device";

/**
 * GET /api/device/capture — 기기가 "지금 찍어 달라는 요청이 있나요?" 하고 묻는다
 *
 * Authorization: Bearer <기기 토큰>
 * 응답: { capture: true | false }
 *
 * 파이가 10초마다 부른다. 찍은 사진을 /api/device/snapshots 로 올리면 요청이 지워진다.
 * 부를 때마다 기기의 last_seen_at 이 갱신되므로, 웹은 이것으로 기기가 켜져 있는지 안다.
 */
export async function GET(req: NextRequest) {
  try {
    const device = await authenticateDevice(req);
    if (!device) {
      return NextResponse.json({ error: "기기를 확인하지 못했습니다." }, { status: 401 });
    }

    return NextResponse.json({ capture: await hasPendingCapture(device.id) });
  } catch (e) {
    console.error("[device:capture]", e);
    return NextResponse.json({ capture: false }, { status: 500 });
  }
}
