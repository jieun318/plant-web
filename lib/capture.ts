import { supabaseServer } from "./supabase-server";

// 지금 찍기 요청. 서버 전용 — 화면에서 import 하지 말 것.
//
// 서버는 파이에 직접 접속할 수 없다. 웹이 요청을 남기면 파이가 주기적으로 물어보고 찍는다.
// DB 표를 새로 만들지 않으려고 Storage 에 기기별 빈 파일 하나를 요청 표시로 둔다.
//   capture-requests/<기기 id>   있으면 요청이 있는 것. 파일의 updated_at 이 요청 시각
// 사진이 올라오면(/api/device/snapshots) 지운다. 그 사진이 요청을 채운다.

const BUCKET = "plant-photos";
const FOLDER = "capture-requests";

/** 파이가 요청을 확인하는 주기(초). pi/observer.py 의 CAPTURE_POLL_SEC 와 맞춘다 */
export const DEVICE_POLL_SEC = 10;

/**
 * 이 시간 안에 기기 소식(last_seen_at)이 있으면 켜져 있다고 본다.
 * 확인 주기의 세 배. 그보다 조용하면 꺼진 것으로 보고 기다리지 않는다.
 */
export const DEVICE_ONLINE_MS = DEVICE_POLL_SEC * 3 * 1000;

/** 이보다 오래된 요청은 버린다. 웹은 60초만 기다리므로 그 뒤에 찍어도 쓰이지 않는다 */
const REQUEST_TTL_MS = 2 * 60 * 1000;

const path = (deviceId: string) => `${FOLDER}/${deviceId}`;

/** 기기가 최근에 서버에 왔는지 */
export function isDeviceOnline(lastSeenAt: string | null, now = Date.now()): boolean {
  return lastSeenAt !== null && now - new Date(lastSeenAt).getTime() <= DEVICE_ONLINE_MS;
}

/** 촬영 요청을 남긴다. 이미 있으면 시각만 새로 바뀐다 */
export async function requestCapture(deviceId: string): Promise<void> {
  const { error } = await supabaseServer.storage
    .from(BUCKET)
    .upload(path(deviceId), new Blob(["{}"], { type: "application/json" }), {
      upsert: true,
      contentType: "application/json",
    });

  if (error) throw error;
}

/** 기다리는 요청이 있는지. 오래된 요청은 지우고 없는 것으로 본다 */
export async function hasPendingCapture(deviceId: string): Promise<boolean> {
  // download 는 CDN 캐시를 탈 수 있어 목록(메타데이터)으로 확인한다
  const { data, error } = await supabaseServer.storage
    .from(BUCKET)
    .list(FOLDER, { search: deviceId, limit: 1 });

  if (error) {
    console.warn("[capture:check]", error.message);
    return false;
  }

  const item = data?.find((f) => f.name === deviceId);
  if (!item) return false;

  const stamp = item.updated_at ?? item.created_at;
  const at = stamp ? new Date(stamp).getTime() : NaN;
  if (Number.isNaN(at) || Date.now() - at > REQUEST_TTL_MS) {
    await clearCapture(deviceId);
    return false;
  }

  return true;
}

/** 요청을 지운다. 실패해도 던지지 않는다 — 2분 지나면 어차피 무시된다 */
export async function clearCapture(deviceId: string): Promise<void> {
  const { error } = await supabaseServer.storage.from(BUCKET).remove([path(deviceId)]);
  if (error) console.warn("[capture:clear]", error.message);
}
