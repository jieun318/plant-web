import { cleanRange, cleanWaterNeed } from "./plant";
import type { Identification, IdentifyResult } from "@/types";

// DB 행과 화면이 쓰는 형태를 오간다.
// 서버 전용 코드를 넣지 말 것. 화면(클라이언트 컴포넌트)에서도 import 한다.

/** 판별 기록 한 줄을 화면이 쓰는 판별 결과로 바꾼다. */
export function toIdentifyResult(row: Identification): IdentifyResult {
  return {
    koreanName: row.korean_name,
    scientificName: row.scientific_name ?? "",
    confident: row.confident,
    difficulty: (row.difficulty as IdentifyResult["difficulty"]) ?? "보통",
    origin: row.origin ?? "",
    light: row.light ?? "",
    water: row.water ?? "",
    humidity: row.humidity ?? "",
    repot: row.repot ?? "",
    waterIntervalDays: row.water_interval_days ?? 7,
    // 범위가 없는 예전 기록은 0 으로 둔다. 화면과 상태 판정에서 "없음"으로 다룬다
    tempMin: row.temp_min ?? 0,
    tempMax: row.temp_max ?? 0,
    humidityMin: row.humidity_min ?? 0,
    humidityMax: row.humidity_max ?? 0,
    waterNeed: row.water_need ?? "medium",
    // note 는 저장하지 않는다. 화면에서 쓰지 않아 컬럼을 두지 않았다.
    note: "",
  };
}

/** 판별 결과를 identifications 에 넣을 형태로 바꾼다. */
export function toIdentificationRow(result: IdentifyResult, userId: string, photoUrl: string | null) {
  const temp = cleanRange(result.tempMin, result.tempMax, "temp");
  const humidity = cleanRange(result.humidityMin, result.humidityMax, "humidity");

  return {
    user_id: userId,
    photo_url: photoUrl,
    korean_name: result.koreanName,
    scientific_name: result.scientificName,
    difficulty: result.difficulty,
    origin: result.origin,
    light: result.light,
    water: result.water,
    humidity: result.humidity,
    repot: result.repot,
    water_interval_days: result.waterIntervalDays,
    temp_min: temp?.min ?? null,
    temp_max: temp?.max ?? null,
    humidity_min: humidity?.min ?? null,
    humidity_max: humidity?.max ?? null,
    water_need: cleanWaterNeed(result.waterNeed),
    confident: result.confident,
  };
}

/** 등록할 때 plants 로 복사하는 종 정보. */
export function toPlantSpecies(row: Identification) {
  return {
    species: row.korean_name,
    scientific_name: row.scientific_name,
    difficulty: row.difficulty,
    origin: row.origin,
    light: row.light,
    water: row.water,
    humidity: row.humidity,
    repot: row.repot,
    temp_min: row.temp_min,
    temp_max: row.temp_max,
    humidity_min: row.humidity_min,
    humidity_max: row.humidity_max,
    water_need: row.water_need,
  };
}
