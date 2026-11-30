import { NextRequest, NextResponse } from "next/server";
import { clearCapture, findRegisterRequest, saveRegisterPhoto } from "@/lib/capture";
import { authenticateDevice, cleanMeasuredAt } from "@/lib/device";
import { imageMimeType, withImageType } from "@/lib/image";
import { removePhotos, supabaseServer, uploadPhoto } from "@/lib/supabase-server";

// 기기가 올리는 사진 크기 (4MB). Vercel 은 요청 본문을 4.5MB 까지만 받는다.
// 그보다 크면 이 라우트에 닿기 전에 413 으로 끊기므로 여기서 먼저 막는다.
// 파이 카메라 사진(1280×960 JPEG)은 보통 1MB 아래다.
const MAX_SIZE = 4 * 1024 * 1024;

/**
 * POST /api/device/snapshots — 기기가 보내는 사진
 *
 * Authorization: Bearer <기기 토큰>
 * multipart/form-data: photo=<파일>, capturedAt=2026-09-28T01:00:00Z
 *
 * 같은 기기의 같은 시각은 한 줄만 남는다. 이미 받은 시각을 다시 보내면
 * 사진을 올리지 않고 성공으로 답한다 (Storage 에 주인 없는 파일이 쌓이지 않게).
 */
export async function POST(req: NextRequest) {
  try {
    const device = await authenticateDevice(req);
    if (!device) {
      return NextResponse.json({ error: "기기를 확인하지 못했습니다." }, { status: 401 });
    }

    const form = await req.formData();
    const raw = form.get("photo");
    const capturedAt = cleanMeasuredAt(form.get("capturedAt"));

    if (!(raw instanceof File)) {
      return NextResponse.json({ error: "사진이 없습니다." }, { status: 400 });
    }

    if (!capturedAt) {
      return NextResponse.json({ error: "촬영 시각이 올바르지 않습니다." }, { status: 400 });
    }

    const mime = imageMimeType(raw);
    if (!mime) {
      return NextResponse.json({ error: "이미지 파일만 올릴 수 있습니다." }, { status: 400 });
    }

    if (raw.size > MAX_SIZE) {
      return NextResponse.json({ error: "4MB 이하 사진만 올릴 수 있습니다." }, { status: 400 });
    }

    // 식물 추가 1단계에서 "기기 카메라로 찍기" 로 요청한 사진이면 등록용이다.
    // 지금 연결된 식물의 관찰 사진(plant_snapshots)으로 남기지 않고 임시 자리에 둔다.
    // 파이는 용도를 모르고 평소처럼 올린다. 여기서 가른다.
    const registerId = await findRegisterRequest(device.id, capturedAt);
    if (registerId) {
      await saveRegisterPhoto(device.id, registerId, withImageType(raw, mime));
      return NextResponse.json({ ok: true, register: true }, { status: 201 });
    }

    // 네트워크가 끊겼다 다시 보낸 사진. 기록이 이미 있으면 올리지 않는다.
    const { data: existing } = await supabaseServer
      .from("plant_snapshots")
      .select("photo_url")
      .eq("device_id", device.id)
      .eq("captured_at", capturedAt)
      .maybeSingle();

    if (existing) {
      return NextResponse.json({ ok: true, photoUrl: existing.photo_url, duplicate: true });
    }

    // 식물 사진과 섞이지 않게 기기별 폴더에 둔다
    const photoUrl = await uploadPhoto(withImageType(raw, mime), `${device.user_id}/${device.id}`);

    const { data: inserted, error } = await supabaseServer
      .from("plant_snapshots")
      .upsert(
        {
          device_id: device.id,
          plant_id: device.plant_id,
          photo_url: photoUrl,
          captured_at: capturedAt,
        },
        { onConflict: "device_id,captured_at", ignoreDuplicates: true }
      )
      .select("id");

    if (error) {
      console.error("[device:snapshots]", error.code, error.message, error.details);
      await removePhotos([photoUrl]);
      return NextResponse.json({ error: "기록하지 못했습니다." }, { status: 500 });
    }

    // 위 확인과 이 사이에 같은 사진이 먼저 들어왔다. 방금 올린 파일은 쓰이지 않는다.
    if (!inserted?.length) {
      await removePhotos([photoUrl]);
      return NextResponse.json({ ok: true, duplicate: true });
    }

    // 웹이 "지금 찍어 주세요" 를 남겨 두었다면 이 사진이 그 요청을 채운다
    await clearCapture(device.id);

    return NextResponse.json({ ok: true, photoUrl }, { status: 201 });
  } catch (e) {
    console.error("[device:snapshots]", e);
    return NextResponse.json({ error: "기록하지 못했습니다." }, { status: 500 });
  }
}
