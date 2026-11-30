import { NextRequest, NextResponse } from "next/server";
import {
  askDiagnosisQuestion,
  concludeDiagnosis,
  diagnoseFromCamera,
  loadPhoto,
} from "@/lib/gemini";
import { summarizeReadings } from "@/lib/observation";
import { SOIL_DRY_BELOW } from "@/lib/plant";
import { getUserId, supabaseServer } from "@/lib/supabase-server";
import type { DiagnosisAnswer, DiagnosisEvidence, Plant, SensorReading } from "@/types";

// 명세: 질문은 최대 3개. 그 이상 묻지 않는다.
const MAX_QUESTIONS = 3;

const WEEK = 7 * 24 * 60 * 60 * 1000;

type DiagnosePlant = Pick<
  Plant,
  | "species"
  | "photo_url"
  | "water_interval"
  | "water_need"
  | "temp_min"
  | "temp_max"
  | "humidity_min"
  | "humidity_max"
>;

type LatestReading = Pick<SensorReading, "temperature" | "humidity" | "soil_moisture" | "measured_at">;

/** 최신 측정과 최근 7일 기록. 진단 프롬프트와 결과 화면의 근거가 같은 값을 쓴다 */
async function loadSensorEvidence(plantId: string) {
  const [latest, week] = await Promise.all([
    supabaseServer
      .from("sensor_readings")
      .select("temperature, humidity, soil_moisture, measured_at")
      .eq("plant_id", plantId)
      .order("measured_at", { ascending: false })
      .limit(1)
      .maybeSingle<LatestReading>(),
    supabaseServer
      .from("sensor_readings")
      .select("*")
      .eq("plant_id", plantId)
      .gte("measured_at", new Date(Date.now() - WEEK).toISOString())
      .returns<SensorReading[]>(),
  ]);

  return {
    latest: latest.data ?? null,
    week: summarizeReadings(week.data ?? []),
  };
}

type Body = {
  plantId?: string;
  answers?: DiagnosisAnswer[];
  /** 진단 버튼으로 촬영을 요청한 시각 (POST /api/plants/[id]/capture). 요청하지 못했으면 없다 */
  requestedAt?: string | null;
};

/**
 * 쓴 사진이 방금 찍은 것인지. 클라이언트 말을 믿지 않고 사진이 서버에 올라온 시각으로 정한다.
 * 사진 기록이 남아 있어도 기기 연결을 해제했으면 no-device.
 */
function captureState(
  uploadedAt: string,
  requestedAt: string | null,
  hasDevice: boolean
): DiagnosisEvidence["capture"] {
  if (!hasDevice) return "no-device";

  const requested = requestedAt ? new Date(requestedAt).getTime() : NaN;
  if (!Number.isNaN(requested) && new Date(uploadedAt).getTime() >= requested) return "fresh";

  return "no-response";
}

/**
 * POST /api/diagnose
 * 카메라 사진이 있으면 질문 없이 사진 + 센서 기록으로 바로 결론을 돌려준다.
 * 없으면 답변이 3개 미만일 때 다음 질문을, 다 모이면 결론을 돌려준다.
 */
export async function POST(req: NextRequest) {
  try {
    const userId = await getUserId(req);
    if (!userId) {
      return NextResponse.json(
        { error: "사용자를 확인하지 못했습니다." },
        { status: 401 }
      );
    }

    const { plantId, answers = [], requestedAt = null }: Body = await req.json();

    if (!plantId) {
      return NextResponse.json(
        { error: "어떤 식물인지 알 수 없습니다." },
        { status: 400 }
      );
    }

    const { data: plant } = await supabaseServer
      .from("plants")
      .select(
        "species, photo_url, water_interval, water_need, temp_min, temp_max, humidity_min, humidity_max"
      )
      .eq("id", plantId)
      .eq("user_id", userId)
      .maybeSingle<DiagnosePlant>();

    if (!plant) {
      return NextResponse.json({ error: "없는 식물입니다." }, { status: 404 });
    }

    const waterNeed = plant.water_need ?? "medium";

    // 파이 카메라 최신 사진. 진단 버튼으로 방금 찍었다면 그 사진이 가장 최근이다
    const [{ data: latestShot }, { data: device }] = await Promise.all([
      supabaseServer
        .from("plant_snapshots")
        .select("photo_url, captured_at, created_at")
        .eq("plant_id", plantId)
        .order("captured_at", { ascending: false })
        .limit(1)
        .maybeSingle<{ photo_url: string; captured_at: string; created_at: string }>(),
      supabaseServer.from("devices").select("id").eq("plant_id", plantId).maybeSingle(),
    ]);

    // 카메라 사진이 있으면 질문 없이 사진과 센서 기록으로 바로 진단한다.
    // 질문에 이미 답하기 시작했으면 끝까지 문답으로 간다 (중간에 방식이 바뀌지 않게).
    if (latestShot && answers.length === 0) {
      const [photo, sensors] = await Promise.all([
        loadPhoto(latestShot.photo_url),
        loadSensorEvidence(plantId),
      ]);

      // 사진을 못 읽으면 아래 문답으로 넘어간다
      if (photo) {
        const evidence: DiagnosisEvidence = {
          source: "camera",
          photoUrl: latestShot.photo_url,
          capturedAt: latestShot.captured_at,
          capture: captureState(latestShot.created_at, requestedAt, Boolean(device)),
          latest: sensors.latest,
          week: sensors.week,
          waterNeed,
          soilDryBelow: SOIL_DRY_BELOW[waterNeed],
        };

        const hasTemp = plant.temp_min !== null && plant.temp_max !== null;
        const hasHumidity = plant.humidity_min !== null && plant.humidity_max !== null;

        const result = await diagnoseFromCamera({
          species: plant.species,
          photo,
          evidence,
          waterInterval: plant.water_interval,
          tempRange: hasTemp ? `${plant.temp_min}–${plant.temp_max}°C` : null,
          humidityRange: hasHumidity ? `${plant.humidity_min}–${plant.humidity_max}%` : null,
        });

        return NextResponse.json({
          done: true,
          result,
          photoUrl: evidence.photoUrl,
          evidence,
        });
      }
    }

    // 카메라 사진이 없으면 등록 사진을 보며 문답으로 진단한다
    const photo = await loadPhoto(plant.photo_url);

    if (answers.length < MAX_QUESTIONS) {
      const question = await askDiagnosisQuestion(plant.species, answers, photo);
      return NextResponse.json({ done: false, question });
    }

    const result = await concludeDiagnosis(plant.species, answers, photo);
    const evidence: DiagnosisEvidence = {
      source: photo ? "registered" : "none",
      photoUrl: photo ? plant.photo_url : null,
      capturedAt: null,
      latest: null,
      week: null,
      waterNeed,
      soilDryBelow: SOIL_DRY_BELOW[waterNeed],
    };

    // 결과 화면에는 AI 가 실제로 본 사진을 보여준다
    return NextResponse.json({ done: true, result, photoUrl: evidence.photoUrl, evidence });
  } catch (e) {
    console.error("[diagnose]", e);
    return NextResponse.json(
      { error: "진단하지 못했습니다. 잠시 후 다시 시도해 주세요." },
      { status: 500 }
    );
  }
}
