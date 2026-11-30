import { supabaseServer } from "./supabase-server";

// 지금 찍기 요청. 서버 전용 — 화면에서 import 하지 말 것.
//
// 서버는 파이에 직접 접속할 수 없다. 웹이 요청을 남기면 파이가 주기적으로 물어보고 찍는다.
// DB 표를 새로 만들지 않으려고 Storage 에 빈 파일을 표시로 둔다. 파일의 updated_at 이 그 시각.
//
//   capture-requests/<기기 id>                      관찰용 (진단 버튼). 사진은 plant_snapshots 로
//   capture-requests/<기기 id>.register.<요청 id>   등록용 (식물 추가 1단계). 사진은 아래 임시 자리로
//   capture-requests/<기기 id>.watch                누가 등록 화면·식물 페이지를 보고 있다 → 파이가 2초마다 확인
//   capture-requests/<기기 id>.ack                  파이가 요청을 알아채고 찍기 시작했다 → 웹에 "촬영 중"
//   capture-results/<기기 id>/<요청 id>             등록용 사진. 웹이 한 번 가져가면 지운다
//
// 파이는 용도를 모른다. 요청이 있으면 찍어서 /api/device/snapshots 로 올릴 뿐이다.
// 용도는 사진을 받는 서버가 요청 파일 이름을 보고 가른다.

const BUCKET = "plant-photos";
const REQUESTS = "capture-requests";
const RESULTS = "capture-results";
const REGISTER = ".register.";
const WATCH = ".watch";
const ACK = ".ack";

/** 평소 파이가 요청을 확인하는 주기(초). pi/observer.py 의 CAPTURE_POLL_SEC 와 맞춘다 */
export const DEVICE_POLL_SEC = 10;
/** 누가 화면을 보고 있을 때의 확인 주기(초). pi/observer.py 의 FAST_POLL_SEC 와 맞춘다 */
export const FAST_POLL_SEC = 2;

/**
 * 이 시간 안에 기기 소식(last_seen_at)이 있으면 켜져 있다고 본다.
 * 평소 확인 주기의 세 배. 그보다 조용하면 꺼진 것으로 보고 기다리지 않는다.
 */
export const DEVICE_ONLINE_MS = DEVICE_POLL_SEC * 3 * 1000;

/** 이보다 오래된 요청은 버린다. 웹은 60초만 기다리므로 그 뒤에 찍어도 쓰이지 않는다 */
const REQUEST_TTL_MS = 2 * 60 * 1000;

/**
 * 화면을 보고 있다는 표시가 이만큼 새로 오지 않으면 빠른 모드를 끈다.
 * 웹은 15초마다 보내고, 5분 동안 손대지 않은 화면은 보내지 않는다 (lib/useDeviceWatch.ts).
 * 그래서 화면을 켜 둔 채 떠나도 빠른 모드는 길어야 5분 45초다.
 */
const WATCH_TTL_MS = 45 * 1000;

/** 파이가 알아챈 표시와 요청 시각을 비교할 때 두는 여유. 시계는 다 서버 쪽이라 작게 둔다 */
const ACK_SLACK_MS = 2 * 1000;

/**
 * 등록용 요청 이후에 찍은 사진만 등록 사진으로 쓴다. 파이 시계가 조금 어긋날 수 있어 여유를 둔다.
 * 네트워크가 끊겼다가 뒤늦게 올라오는 예전 사진이 등록 사진으로 잘못 쓰이지 않게 하려는 것이다.
 */
const CLOCK_SLACK_MS = 60 * 1000;

const ID_PATTERN = /^[0-9a-f-]{36}$/i;

/** 요청 id 가 우리가 만든 형식인지. Storage 경로에 들어가므로 꼭 확인한다 */
export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

const markerPath = (name: string) => `${REQUESTS}/${name}`;
const registerName = (deviceId: string, requestId: string) => `${deviceId}${REGISTER}${requestId}`;
const resultPath = (deviceId: string, requestId: string) => `${RESULTS}/${deviceId}/${requestId}`;

/** 기기가 최근에 서버에 왔는지 */
export function isDeviceOnline(lastSeenAt: string | null, now = Date.now()): boolean {
  return lastSeenAt !== null && now - new Date(lastSeenAt).getTime() <= DEVICE_ONLINE_MS;
}

async function writeMarker(name: string): Promise<void> {
  const { error } = await supabaseServer.storage
    .from(BUCKET)
    .upload(markerPath(name), new Blob(["{}"], { type: "application/json" }), {
      upsert: true,
      contentType: "application/json",
    });

  if (error) throw error;
}

async function remove(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const { error } = await supabaseServer.storage.from(BUCKET).remove(paths);
  if (error) console.warn("[capture:remove]", error.message);
}

type Kind = "observe" | "register" | "watch" | "ack";
type Marker = { kind: Kind; name: string; at: number };

function kindOf(name: string, deviceId: string): Kind | null {
  if (name === deviceId) return "observe";
  if (name === deviceId + WATCH) return "watch";
  if (name === deviceId + ACK) return "ack";
  if (name.startsWith(deviceId + REGISTER)) return "register";
  return null;
}

/** 이 기기 앞으로 남은 표시들. 오래된 것은 지우고 뺀다 */
async function listMarkers(deviceId: string): Promise<Marker[]> {
  // download 는 CDN 캐시를 탈 수 있어 목록(메타데이터)으로 확인한다
  const { data, error } = await supabaseServer.storage
    .from(BUCKET)
    .list(REQUESTS, { search: deviceId, limit: 20 });

  if (error) {
    console.warn("[capture:list]", error.message);
    return [];
  }

  const now = Date.now();
  const fresh: Marker[] = [];
  const stale: string[] = [];

  for (const item of data ?? []) {
    const kind = kindOf(item.name, deviceId);
    if (!kind) continue;

    const stamp = item.updated_at ?? item.created_at;
    const at = stamp ? new Date(stamp).getTime() : NaN;
    const ttl = kind === "watch" ? WATCH_TTL_MS : REQUEST_TTL_MS;

    if (Number.isNaN(at) || now - at > ttl) stale.push(markerPath(item.name));
    else fresh.push({ kind, name: item.name, at });
  }

  await remove(stale);
  return fresh;
}

const isRequest = (m: Marker) => m.kind === "observe" || m.kind === "register";

// ── 파이가 묻는 것 ──────────────────────────────────────────────────

export type DeviceCaptureStatus = {
  /** 찍어야 할 요청이 있다 (용도는 상관없다) */
  capture: boolean;
  /** 누가 화면을 보고 있거나 요청이 있다 → 2초마다 확인하고 카메라를 켜 둔다 */
  fast: boolean;
  /** 가장 오래 기다린 요청이 남은 지 몇 ms 됐는지. 파이 로그의 "알아채기까지" */
  ageMs: number | null;
};

/** 파이가 10초(빠른 모드 2초)마다 부른다. 요청이 있으면 "알아챔" 표시를 남긴다 */
export async function deviceCaptureStatus(deviceId: string): Promise<DeviceCaptureStatus> {
  const markers = await listMarkers(deviceId);
  const requests = markers.filter(isRequest);
  const watched = markers.some((m) => m.kind === "watch");

  if (requests.length > 0) {
    // 웹이 "요청 전달됨" 에서 "촬영 중" 으로 넘어가는 표시. 실패해도 촬영은 한다
    await writeMarker(deviceId + ACK).catch((e) => console.warn("[capture:ack]", e));
  }

  const oldest = Math.min(...requests.map((m) => m.at));
  return {
    capture: requests.length > 0,
    fast: watched || requests.length > 0,
    ageMs: requests.length > 0 ? Math.max(0, Date.now() - oldest) : null,
  };
}

/** 용도와 상관없이 기다리는 요청이 하나라도 있는지 */
export async function hasPendingCapture(deviceId: string): Promise<boolean> {
  return (await listMarkers(deviceId)).some(isRequest);
}

// ── 화면을 보고 있다는 표시 (빠른 모드) ─────────────────────────────

/** 이 기기들을 빠른 모드로. 웹이 15초마다 부른다 */
export async function watchDevices(deviceIds: string[]): Promise<void> {
  await Promise.all(
    deviceIds.map((id) => writeMarker(id + WATCH).catch((e) => console.warn("[capture:watch]", e)))
  );
}

// ── 관찰용 (진단 버튼) ──────────────────────────────────────────────

/** 관찰용 촬영 요청을 남긴다. 이미 있으면 시각만 새로 바뀐다 */
export async function requestCapture(deviceId: string): Promise<void> {
  await writeMarker(deviceId);
}

/** 관찰용 요청을 지운다. 사진이 plant_snapshots 에 들어가면 부른다 */
export async function clearCapture(deviceId: string): Promise<void> {
  await remove([markerPath(deviceId)]);
}

/** 이 시각 이후로 파이가 요청을 알아챘는지. 진단 화면의 "촬영 중" */
export async function ackedSince(deviceId: string, since: number): Promise<boolean> {
  return (await listMarkers(deviceId)).some(
    (m) => m.kind === "ack" && m.at >= since - ACK_SLACK_MS
  );
}

// ── 등록용 (식물 추가 1단계) ────────────────────────────────────────

/** 등록용 촬영 요청을 남기고 요청 id 를 돌려준다 */
export async function requestRegisterCapture(deviceId: string): Promise<string> {
  const requestId = crypto.randomUUID();
  await writeMarker(registerName(deviceId, requestId));
  return requestId;
}

/** 등록 요청의 지금 단계. 요청이 남아 있지 않으면 null (사진이 왔거나 오래돼 버려졌다) */
export async function registerStage(
  deviceId: string,
  requestId: string
): Promise<"sent" | "shooting" | null> {
  const markers = await listMarkers(deviceId);
  const request = markers.find((m) => m.name === registerName(deviceId, requestId));
  if (!request) return null;

  const acked = markers.some((m) => m.kind === "ack" && m.at >= request.at - ACK_SLACK_MS);
  return acked ? "shooting" : "sent";
}

/**
 * 방금 올라온 사진이 등록용 요청을 채우는지. 채우면 그 요청 id, 아니면 null.
 * 요청보다 먼저 찍힌 사진(뒤늦게 올라온 예전 사진)은 등록 사진으로 쓰지 않는다.
 */
export async function findRegisterRequest(
  deviceId: string,
  capturedAt: string
): Promise<string | null> {
  const shot = new Date(capturedAt).getTime();

  const match = (await listMarkers(deviceId))
    .filter((m) => m.kind === "register")
    .filter((m) => shot >= m.at - CLOCK_SLACK_MS)
    // 여러 개면 가장 최근 요청. 앞의 것은 사용자가 이미 포기했다
    .sort((a, b) => b.at - a.at)[0];

  return match ? match.name.slice((deviceId + REGISTER).length) : null;
}

/** 등록용 사진을 임시 자리에 두고 요청을 지운다. plant_snapshots 에는 넣지 않는다 */
export async function saveRegisterPhoto(
  deviceId: string,
  requestId: string,
  photo: File
): Promise<void> {
  const { error } = await supabaseServer.storage
    .from(BUCKET)
    .upload(resultPath(deviceId, requestId), photo, { upsert: true, contentType: photo.type });

  if (error) throw error;

  // 사진을 둔 다음에 지운다. 순서가 바뀌면 저장에 실패했을 때 요청도 사진도 없어진다
  await remove([markerPath(registerName(deviceId, requestId))]);
}

/**
 * 등록용 사진을 가져온다. 아직 안 왔으면 null.
 * 한 번 가져가면 지운다 — 판별은 웹이 이 사진을 /api/identify 로 다시 보내서 한다.
 */
export async function takeRegisterPhoto(
  deviceId: string,
  requestId: string
): Promise<Blob | null> {
  const path = resultPath(deviceId, requestId);

  // 아직 없는 파일을 download 하면 "없음" 이 캐시될 수 있어 목록으로 먼저 확인한다
  const { data: found } = await supabaseServer.storage
    .from(BUCKET)
    .list(`${RESULTS}/${deviceId}`, { search: requestId, limit: 1 });
  if (!found?.some((f) => f.name === requestId)) return null;

  const { data, error } = await supabaseServer.storage.from(BUCKET).download(path);
  if (error || !data) return null;

  await remove([path]);
  return data;
}
