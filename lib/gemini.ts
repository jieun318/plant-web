import { GoogleGenAI } from "@google/genai";
import { formatDateTime, formatHumidity, formatSpan, formatTemp } from "./format";
import { TREND_UNCLEAR } from "./observation";
import { WATER_NEED_LABEL } from "./plant";
import {
  DIAGNOSE_CAMERA_PROMPT,
  DIAGNOSE_QUESTION_PROMPT,
  DIAGNOSE_RESULT_PROMPT,
  GUIDE_PROMPT,
  IDENTIFY_PROMPT,
  OBSERVE_PROMPT,
} from "./prompts";
import type {
  DiagnosisAnswer,
  DiagnosisEvidence,
  DiagnosisQuestion,
  DiagnosisResult,
  GuideContent,
  GuideTopic,
  IdentifyResult,
  LeafStatus,
  ObservationComment,
  ReadingStats,
} from "@/types";

// 이 파일은 서버에서만 import 할 것.
// 클라이언트 컴포넌트에서 부르면 API 키가 브라우저에 노출된다.

// AI Studio 에서 쓸 수 있는 모델명이 바뀌면 여기만 고치면 된다.
const MODEL = "gemini-3.8-flash";

function getClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY 가 없습니다. .env.local 을 확인하세요.");
  }
  return new GoogleGenAI({ apiKey });
}

// 모델이 ```json 으로 감싸서 보내는 경우가 있어 벗겨낸다
function parseJson<T>(raw: string): T {
  let text = raw.trim();

  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json)?/, "").replace(/```$/, "").trim();
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`JSON 파싱 실패: ${text.slice(0, 200)}`);
  }
}

/**
 * 사진으로 식물 종을 판별한다.
 * @param base64 이미지 base64 (data URL 접두사 없이)
 * @param mimeType image/jpeg 등
 */
export async function identifyPlant(
  base64: string,
  mimeType: string
): Promise<IdentifyResult> {
  const ai = getClient();

  const res = await ai.models.generateContent({
    model: MODEL,
    contents: [
      { inlineData: { mimeType, data: base64 } },
      { text: IDENTIFY_PROMPT },
    ],
  });

  const text = res.text;
  if (!text) throw new Error("응답이 비어 있습니다.");

  return parseJson<IdentifyResult>(text);
}

type Part =
  | { inlineData: { mimeType: string; data: string } }
  | { text: string };

export type Photo = { base64: string; mimeType: string };

/** 주소에 있는 사진을 Gemini 에 넣을 수 있는 형태로 가져온다. 실패하면 null. */
export async function loadPhoto(url: string | null): Promise<Photo | null> {
  if (!url) return null;

  try {
    const res = await fetch(url);
    if (!res.ok) return null;

    const buffer = Buffer.from(await res.arrayBuffer());
    return {
      base64: buffer.toString("base64"),
      mimeType: res.headers.get("content-type") ?? "image/jpeg",
    };
  } catch {
    // 사진을 못 읽어도 나머지는 이어간다
    return null;
  }
}

/** 사진이 없을 수도 있으므로 파트를 조립해서 보낸다. */
async function ask<T>(parts: Part[]): Promise<T> {
  const ai = getClient();
  const res = await ai.models.generateContent({ model: MODEL, contents: parts });

  const text = res.text;
  if (!text) throw new Error("응답이 비어 있습니다.");

  return parseJson<T>(text);
}

/** 식물 정보와 지금까지의 답변을 사람이 읽는 형태로 만든다. */
function context(species: string, answers: DiagnosisAnswer[]): string {
  const history = answers.length
    ? answers.map((a, i) => `${i + 1}. ${a.question} → ${a.answer}`).join("\n")
    : "(아직 없음)";

  return `식물: ${species}\n\n지금까지의 문답:\n${history}`;
}

function buildParts(prompt: string, species: string, answers: DiagnosisAnswer[], photo: Photo | null): Part[] {
  const parts: Part[] = [];
  if (photo) {
    parts.push({ inlineData: { mimeType: photo.mimeType, data: photo.base64 } });
  }
  parts.push({ text: `${context(species, answers)}\n\n${prompt}` });
  return parts;
}

/** 원인을 좁히기 위한 다음 질문 하나를 받는다. */
export async function askDiagnosisQuestion(
  species: string,
  answers: DiagnosisAnswer[],
  photo: Photo | null
): Promise<DiagnosisQuestion> {
  return ask<DiagnosisQuestion>(
    buildParts(DIAGNOSE_QUESTION_PROMPT, species, answers, photo)
  );
}

/** 답변을 종합해 결론을 받는다. */
export async function concludeDiagnosis(
  species: string,
  answers: DiagnosisAnswer[],
  photo: Photo | null
): Promise<DiagnosisResult> {
  return ask<DiagnosisResult>(
    buildParts(DIAGNOSE_RESULT_PROMPT, species, answers, photo)
  );
}

export type CameraDiagnoseInput = {
  species: string;
  photo: Photo;
  evidence: DiagnosisEvidence;
  /** 지금 물주기 간격(일). 그대로 두면 되는지 판단하는 기준 */
  waterInterval: number;
  tempRange: string | null;
  humidityRange: string | null;
};

const LEAF_STATUSES: LeafStatus[] = ["issue", "ok", "unclear"];

const formatPercent = (v: number) => `${Math.round(v)}%`;

function statsLine(label: string, s: ReadingStats, unit: (v: number) => string): string {
  return `${label} 평균 ${unit(s.avg)} · 최저 ${unit(s.min)} · 최고 ${unit(s.max)}`;
}

/** 센서 기록을 사람이 읽는 줄로. 없는 값은 "기록 없음" 이라고 분명히 적는다 */
function evidenceLines(input: CameraDiagnoseInput): string[] {
  const { evidence: e } = input;

  const lines = [
    `식물: ${input.species}`,
    `지금 물주기 간격: ${input.waterInterval}일`,
    `물 좋아하는 정도: ${WATER_NEED_LABEL[e.waterNeed]} — 흙 수분이 ${e.soilDryBelow}% 아래면 물 줄 때`,
    `적정 온도: ${input.tempRange ?? "모름"}`,
    `적정 습도: ${input.humidityRange ?? "모름"}`,
    `사진 촬영 시각: ${e.capturedAt ? formatDateTime(e.capturedAt) : "모름"}`,
  ];

  if (e.latest) {
    const soil =
      e.latest.soil_moisture === null
        ? "흙 수분 기록 없음"
        : `흙 수분 ${formatPercent(e.latest.soil_moisture)}`;
    lines.push(
      `최신 측정 (${formatDateTime(e.latest.measured_at)}): 온도 ${formatTemp(e.latest.temperature)}, 습도 ${formatHumidity(e.latest.humidity)}, ${soil}`
    );
  } else {
    lines.push("최신 측정: 기록 없음");
  }

  if (!e.week) {
    lines.push("최근 7일 기록: 없음", `추세: ${TREND_UNCLEAR}`);
  } else {
    lines.push(
      `최근 7일 기록: ${e.week.count}회`,
      `실제 기록 기간: ${formatSpan(e.week.from, e.week.to)}`
    );

    if (e.week.trendReliable) {
      lines.push(
        "추세: 판단 가능",
        `- ${statsLine("온도", e.week.temp, formatTemp)}`,
        `- ${statsLine("습도", e.week.humidity, formatHumidity)}`,
        e.week.soil ? `- ${statsLine("흙 수분", e.week.soil, formatPercent)}` : "- 흙 수분: 기록 없음"
      );
    } else {
      // 기록이 짧으면 평균·최저·최고를 아예 주지 않는다. 주면 추세처럼 인용한다
      lines.push(`추세: ${TREND_UNCLEAR}`);
    }
  }

  return lines;
}

function cleanList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((v) => String(v ?? "").trim())
    .filter(Boolean)
    .slice(0, max);
}

/**
 * 질문 없이 카메라 사진과 센서 기록으로 진단한다.
 * 모델 답은 그대로 믿지 않고 형식을 다듬는다. 결과 화면이 깨지지 않게.
 */
export async function diagnoseFromCamera(input: CameraDiagnoseInput): Promise<DiagnosisResult> {
  const raw = await ask<Record<string, unknown>>([
    { inlineData: { mimeType: input.photo.mimeType, data: input.photo.base64 } },
    { text: `${evidenceLines(input).join("\n")}\n\n${DIAGNOSE_CAMERA_PROMPT}` },
  ]);

  const status = LEAF_STATUSES.includes(raw.leafStatus as LeafStatus)
    ? (raw.leafStatus as LeafStatus)
    : "unclear";
  const leafFindings = status === "issue" ? cleanList(raw.leafFindings, 3) : [];
  // 이상이 있다면서 무엇인지 못 대면 이상으로 치지 않는다
  const leafStatus = status === "issue" && leafFindings.length === 0 ? "unclear" : status;

  // 지금 간격과 같으면 바꾸지 않는다 (0). 저장할 때 0 은 건너뛴다
  const interval = Math.round(Number(raw.waterIntervalDays));
  const waterIntervalDays =
    Number.isFinite(interval) && interval > 0 && interval !== input.waterInterval ? interval : 0;

  return {
    cause: String(raw.cause ?? "").trim() || "원인을 찾기 어려워요",
    title: String(raw.title ?? "").trim() || "지금 상태를 지켜봐 주세요",
    reasons: cleanList(raw.reasons, 3),
    actions: cleanList(raw.actions, 3),
    waterIntervalDays,
    leafStatus,
    leafFindings,
  };
}

const TOPIC_LABEL: Record<GuideTopic, string> = {
  water: "물주기",
  light: "빛",
  repot: "분갈이",
  fertilize: "비료",
};

export type GuideInput = {
  species: string;
  scientificName: string | null;
  /** 두는 자리. 없을 수 있다 */
  location: string | null;
  /** 등록 후 며칠째인지 */
  days: number;
  topic: GuideTopic;
};

/**
 * 한 탭의 관리법을 받는다.
 *
 * 종명만 주면 검색 결과와 같은 답이 온다.
 * 두는 자리와 키운 기간을 함께 줘야 이 사람의 식물에 맞는 답이 된다.
 */
export async function buildGuide(input: GuideInput): Promise<GuideContent> {
  const facts = [
    `식물: ${input.species}${input.scientificName ? ` (${input.scientificName})` : ""}`,
    `두는 자리: ${input.location || "알려주지 않음"}`,
    `키운 기간: 등록 후 ${input.days}일째`,
    `알고 싶은 것: ${TOPIC_LABEL[input.topic]}`,
  ].join("\n");

  return ask<GuideContent>([{ text: `${facts}\n\n${GUIDE_PROMPT}` }]);
}

export type ObserveInput = {
  species: string;
  /** 오늘 사진. 없으면 온습도만 보고 쓴다 */
  today: Photo | null;
  /** 어제(또는 그 전) 사진. 비교 대상이 없으면 null */
  previous: Photo | null;
  avgTemp: number | null;
  avgHumidity: number | null;
  tempRange: string | null;
  humidityRange: string | null;
};

/**
 * 하루 관찰 코멘트를 받는다.
 * 사진 두 장(어제 → 오늘)과 하루 평균 온습도만 주고, 거기서 보이는 것만 쓰게 한다.
 */
export async function buildObservation(input: ObserveInput): Promise<ObservationComment> {
  const lines = [
    `식물: ${input.species}`,
    input.avgTemp === null
      ? "하루 평균 온도: 기록 없음"
      : `하루 평균 온도: ${input.avgTemp}°C${input.tempRange ? ` (적정 ${input.tempRange})` : ""}`,
    input.avgHumidity === null
      ? "하루 평균 습도: 기록 없음"
      : `하루 평균 습도: ${input.avgHumidity}%${input.humidityRange ? ` (적정 ${input.humidityRange})` : ""}`,
    input.previous ? "사진은 두 장이다. 첫 장이 어제, 둘째 장이 오늘이다." : "사진은 오늘 한 장뿐이다.",
  ];

  const parts: Part[] = [];
  if (input.previous) {
    parts.push({ inlineData: { mimeType: input.previous.mimeType, data: input.previous.base64 } });
  }
  if (input.today) {
    parts.push({ inlineData: { mimeType: input.today.mimeType, data: input.today.base64 } });
  }
  parts.push({ text: `${lines.join("\n")}\n\n${OBSERVE_PROMPT}` });

  const result = await ask<ObservationComment>(parts);

  return {
    comment: String(result.comment ?? "").trim(),
    // 모델이 문자열로 줄 때가 있다
    visibleChange: result.visibleChange === true || String(result.visibleChange) === "true",
  };
}
