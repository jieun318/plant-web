"use client";

import { useRouter } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import PageShell from "@/components/layout/PageShell";
import ReasonList from "@/components/ReasonList";
import Button from "@/components/ui/Button";
import ErrorMessage from "@/components/ui/ErrorMessage";
import Panel from "@/components/ui/Panel";
import SectionTitle from "@/components/ui/SectionTitle";
import StatusText from "@/components/ui/StatusText";
import Caption from "@/components/ui/Caption";
import InfoRow from "@/components/ui/InfoRow";
import PhotoFrame from "@/components/ui/PhotoFrame";
import { apiFetch } from "@/lib/api";
import {
  formatDateTime,
  formatHumidity,
  formatReading,
  formatSpan,
  formatTemp,
} from "@/lib/format";
import { TREND_UNCLEAR } from "@/lib/observation";
import { WATER_NEED_LABEL } from "@/lib/plant";
import type {
  DiagnosisEvidence,
  DiagnosisResult,
  LeafStatus,
  ReadingStats,
} from "@/types";
import {
  getDiagnosisServerSnapshot,
  getDiagnosisSnapshot,
  markDiagnosisSaved,
  subscribeIdentify,
} from "@/lib/handoff";

export default function DiagnosisResultPage() {
  const router = useRouter();
  // undefined = 아직 안 읽음(서버/hydration), null = 넘어온 결과가 없음
  const handoff = useSyncExternalStore(
    subscribeIdentify,
    getDiagnosisSnapshot,
    getDiagnosisServerSnapshot
  );

  const [done, setDone] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!handoff || handoff.saved || saving) return;

    setSaving(true);
    setError(null);

    try {
      const res = await apiFetch(`/api/plants/${handoff.plantId}/diagnose`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          result: handoff.result,
          answers: handoff.answers,
          photoUrl: handoff.photoUrl,
        }),
      });

      if (!res.ok) {
        const data = await res.json();
        setError(data.error ?? "저장하지 못했습니다.");
        return;
      }

      markDiagnosisSaved();
      router.push(`/plants/${handoff.plantId}`);
    } catch {
      setError("저장에 실패했습니다. 연결을 확인해 주세요.");
    } finally {
      setSaving(false);
    }
  }

  if (handoff === undefined) {
    return <PageShell />;
  }

  if (handoff === null) {
    return (
      <PageShell className="max-w-2xl">
        <SectionTitle as="h1">진단 결과가 없어요</SectionTitle>
        <p className="mt-2 text-sm leading-relaxed text-soft">
          진단을 먼저 진행해주세요.
        </p>
        <Button href="/plants" className="mt-6">
          내 식물 보러 가기
        </Button>
      </PageShell>
    );
  }

  const { result } = handoff;

  return (
    <PageShell className="max-w-2xl">
      <SectionTitle as="h1">{result.title}</SectionTitle>
      <p className="mt-2">
        <StatusText>{result.cause}</StatusText>
      </p>

      <Evidence
        result={result}
        evidence={handoff.evidence ?? null}
        photoUrl={handoff.photoUrl}
      />

      <Panel title="이렇게 판단했어요" className="mt-9">
        <ReasonList reasons={result.reasons} />
      </Panel>

      <Panel title="지금 할 일" className="mt-9">
        <ul>
          {result.actions.map((action) => {
            const checked = done.includes(action);

            return (
              <li key={action} className="first:[&>label]:border-t-0 first:[&>label]:pt-0">
                <label className="flex cursor-pointer items-start gap-3 border-t border-hair py-3">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setDone((prev) =>
                        checked ? prev.filter((a) => a !== action) : [...prev, action]
                      )
                    }
                    className="mt-0.5 size-4 shrink-0 accent-ink"
                  />
                  <span
                    className={`text-sm leading-relaxed ${
                      checked ? "text-faint line-through" : "text-ink"
                    }`}
                  >
                    {action}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </Panel>

      {error && <ErrorMessage className="mt-6">{error}</ErrorMessage>}

      {/* 저장하면 물주기 일정이 바뀐다. 모르고 누르면 달력이 갑자기 달라 보인다. */}
      {result.waterIntervalDays > 0 && (
        <p className="mt-8 text-sm leading-relaxed text-soft">
          저장하면 물주기 간격이{" "}
          <span className="font-medium text-ink">{result.waterIntervalDays}일</span>로
          바뀌어요.
        </p>
      )}

      {handoff.saved ? (
        <Button href={`/plants/${handoff.plantId}`} variant="link" className="mt-6">
          저장했어요 · 식물로 돌아가기
        </Button>
      ) : (
        <Button onClick={save} disabled={saving} full className="mt-4">
          {saving ? "저장 중..." : "기록에 저장"}
        </Button>
      )}

      <p className="mt-6 text-xs leading-relaxed text-soft">
        참고용 안내입니다. 상태가 심하면 가까운 화훼농원에 문의하세요.
      </p>
    </PageShell>
  );
}

const LEAF_LABEL: Record<LeafStatus, string> = {
  issue: "잎 이상이 보여요",
  ok: "이상 없음",
  unclear: "사진으로 판단 어려움",
};

const formatPercent = (v: number) => `${Math.round(v)}%`;

function statsText(s: ReadingStats, unit: (v: number) => string): string {
  return `평균 ${unit(s.avg)} · 최저 ${unit(s.min)} · 최고 ${unit(s.max)}`;
}

/** 방금 찍은 사진이 아니면 왜 마지막 사진을 썼는지 알린다 */
function captureNotice(evidence: DiagnosisEvidence): string | null {
  const shot = evidence.capturedAt ? `${formatDateTime(evidence.capturedAt)} 촬영` : "촬영 시각 모름";

  if (evidence.capture === "no-response") {
    return `기기가 응답하지 않아 마지막 사진(${shot})으로 진단했어요`;
  }
  if (evidence.capture === "no-device") {
    return `연결된 기기가 없어 마지막 사진(${shot})으로 진단했어요`;
  }
  return null;
}

/**
 * 판단 근거. AI 가 실제로 본 사진과 촬영 시각, 프롬프트에 넣은 측정값을 그대로 보여준다.
 * 카메라 진단이 아니면 사진만 있다.
 */
function Evidence({
  result,
  evidence,
  photoUrl,
}: {
  result: DiagnosisResult;
  evidence: DiagnosisEvidence | null;
  photoUrl: string | null;
}) {
  const src = evidence?.photoUrl ?? photoUrl;
  const camera = evidence?.source === "camera" ? evidence : null;

  if (!src && !camera) return null;

  const { latest, week } = camera ?? { latest: null, week: null };
  const notice = camera ? captureNotice(camera) : null;

  return (
    <Panel
      title="판단에 쓴 기록"
      aside={camera ? "카메라 사진 · 센서" : "등록 사진 · 문답"}
      className="mt-9"
    >
      {notice && <p className="mb-3 text-sm leading-relaxed text-ink">{notice}</p>}

      {src && (
        <>
          <PhotoFrame src={src} alt="진단에 쓴 사진" />
          <Caption
            left={
              camera?.capturedAt ? `${formatDateTime(camera.capturedAt)} 촬영` : "등록 사진"
            }
          />
        </>
      )}

      {result.leafStatus && (
        <div className="mt-5">
          <p className="flex items-baseline gap-3 text-sm">
            <span className="text-soft">사진으로 본 잎</span>
            {result.leafStatus === "issue" ? (
              <StatusText>{LEAF_LABEL.issue}</StatusText>
            ) : (
              <span className="font-medium text-ink">{LEAF_LABEL[result.leafStatus]}</span>
            )}
          </p>
          {result.leafFindings && result.leafFindings.length > 0 && (
            <div className="mt-3">
              <ReasonList reasons={result.leafFindings} />
            </div>
          )}
        </div>
      )}

      {camera && (
        <dl className="mt-5">
          <InfoRow
            label="최신 측정"
            value={latest ? formatReading(latest) : "기록 없음"}
            mono
          />
          {latest && (
            <InfoRow label="측정 시각" value={formatDateTime(latest.measured_at)} mono />
          )}
          <InfoRow
            label="기록 개수 (최근 7일)"
            value={week ? `${week.count}회` : "기록 없음"}
            mono
          />
          {/* 이 기능 전에 넘어온 결과에는 기간이 없다 */}
          {week?.from && week.to && (
            <InfoRow label="기록 기간" value={formatSpan(week.from, week.to)} mono />
          )}
          {/* 추세를 판단할 만큼 기록이 없으면 AI 에도 평균·최저·최고를 주지 않았다 */}
          {!week?.trendReliable && <InfoRow label="추세" value={TREND_UNCLEAR} />}
          {week?.trendReliable && (
            <>
              <InfoRow label="7일 온도" value={statsText(week.temp, formatTemp)} mono />
              <InfoRow label="7일 습도" value={statsText(week.humidity, formatHumidity)} mono />
              <InfoRow
                label="7일 흙 수분"
                value={week.soil ? statsText(week.soil, formatPercent) : "기록 없음"}
                mono
              />
            </>
          )}
          <InfoRow
            label="흙 수분 기준"
            value={`${WATER_NEED_LABEL[camera.waterNeed]} · ${camera.soilDryBelow}% 아래면 물 줄 때`}
          />
        </dl>
      )}
    </Panel>
  );
}
