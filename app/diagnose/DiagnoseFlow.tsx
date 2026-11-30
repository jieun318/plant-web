"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import PageShell from "@/components/layout/PageShell";
import PlantCard from "@/components/PlantCard";
import Button from "@/components/ui/Button";
import EmptyState from "@/components/ui/EmptyState";
import ErrorMessage from "@/components/ui/ErrorMessage";
import Loading from "@/components/ui/Loading";
import SectionTitle from "@/components/ui/SectionTitle";
import { apiFetch } from "@/lib/api";
import { saveDiagnosis } from "@/lib/handoff";
import type {
  DiagnosisAnswer,
  DiagnosisEvidence,
  DiagnosisQuestion,
  DiagnosisResult,
  Plant,
} from "@/types";

const TOTAL = 3;

type StepResponse = {
  done: boolean;
  question?: DiagnosisQuestion;
  result?: DiagnosisResult;
  photoUrl?: string | null;
  evidence?: DiagnosisEvidence | null;
};

/** 결론이 왔으면 결과를 넘기고 결과 화면으로 간다. 넘겼으면 true */
function handOff(
  router: ReturnType<typeof useRouter>,
  plantId: string,
  data: StepResponse,
  answers: DiagnosisAnswer[]
): boolean {
  if (!data.done || !data.result) return false;

  saveDiagnosis({
    plantId,
    result: data.result,
    answers,
    photoUrl: data.photoUrl ?? null,
    evidence: data.evidence ?? null,
  });
  router.push("/diagnose/result");
  return true;
}

/**
 * 지금까지의 답변을 통째로 보내고 다음 질문이나 결론을 받는다.
 * 상태는 건드리지 않는다. 부르는 쪽에서 처리한다.
 */
async function postDiagnose(
  plantId: string,
  answers: DiagnosisAnswer[],
  requestedAt: string | null
): Promise<StepResponse> {
  const res = await apiFetch("/api/diagnose", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ plantId, answers, requestedAt }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? "진단에 실패했습니다.");

  return data as StepResponse;
}

/** 기기가 사진을 찍어 올리기를 기다리는 최대 시간. 넘으면 마지막 사진으로 진단한다 */
const CAPTURE_WAIT_MS = 60_000;
/** 새 사진이 올라왔는지 확인하는 간격 */
const CAPTURE_CHECK_MS = 1_000;

/** 기기 촬영의 지금 단계. sent 요청 전달됨 / shooting 기기가 알아채고 찍는 중 */
type CaptureStage = "sent" | "shooting";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 기기에 "지금 찍어 주세요" 를 요청하고 새 사진이 올라올 때까지 기다린다 (최대 60초).
 * 요청 시각을 돌려준다. 기기가 없거나 꺼져 있어 요청하지 못했으면 null — 기다리지 않는다.
 * 새 사진이 왔는지는 진단 서버가 요청 시각과 비교해 다시 정한다.
 */
async function captureNow(
  plantId: string,
  onStage: (stage: CaptureStage) => void,
  isAlive: () => boolean
): Promise<string | null> {
  let requestedAt: string;
  const started = performance.now();

  try {
    const res = await apiFetch(`/api/plants/${plantId}/capture`, { method: "POST" });
    const data = await res.json();
    if (!res.ok || data.status !== "requested") return null;
    requestedAt = data.requestedAt;
  } catch {
    // 요청을 못 해도 마지막 사진으로 진단은 할 수 있다
    return null;
  }

  onStage("sent");

  const deadline = Date.now() + CAPTURE_WAIT_MS;
  while (Date.now() < deadline && isAlive()) {
    await sleep(CAPTURE_CHECK_MS);
    try {
      const res = await apiFetch(
        `/api/plants/${plantId}/capture?since=${encodeURIComponent(requestedAt)}`
      );
      if (!res.ok) continue;

      const data = (await res.json()) as { ready: boolean; stage?: string };
      if (data.ready) {
        console.info(`[진단] 사진 받기까지 ${((performance.now() - started) / 1000).toFixed(1)}s`);
        return requestedAt;
      }
      if (data.stage === "sent" || data.stage === "shooting") onStage(data.stage);
    } catch {
      // 한 번 못 물어봐도 다음 차례에 다시 본다
    }
  }

  console.info("[진단] 60초 안에 새 사진이 오지 않아 마지막 사진으로 진단합니다");
  return requestedAt;
}

function message(e: unknown) {
  return e instanceof Error ? e.message : "진단에 실패했습니다.";
}

export default function DiagnoseFlow() {
  const router = useRouter();
  const plantId = useSearchParams().get("plantId");

  const [answers, setAnswers] = useState<DiagnosisAnswer[]>([]);
  const [question, setQuestion] = useState<DiagnosisQuestion | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 기기 촬영 단계. null 이면 기다리는 중이 아니다
  const [stage, setStage] = useState<CaptureStage | null>(null);
  // 촬영을 요청한 시각. 다시 시도할 때도 같은 시각으로 진단한다
  const [requestedAt, setRequestedAt] = useState<string | null>(null);

  // 첫 요청. 기기에 지금 찍기를 요청하고 기다린 뒤 진단한다.
  // 카메라 사진이 있으면 질문 없이 바로 결론이 온다. 없으면 첫 질문이 온다.
  useEffect(() => {
    if (!plantId) return;

    let alive = true;

    (async () => {
      try {
        const at = await captureNow(
          plantId,
          (next) => {
            if (alive) setStage(next);
          },
          () => alive
        );
        if (!alive) return;
        setStage(null);
        setRequestedAt(at);

        const started = performance.now();
        const data = await postDiagnose(plantId, [], at);
        if (data.done) {
          console.info(`[진단] AI 판단 ${((performance.now() - started) / 1000).toFixed(1)}s`);
        }
        if (!alive) return;
        if (handOff(router, plantId, data, [])) return;
        if (data.question) setQuestion(data.question);
      } catch (e) {
        if (alive) setError(message(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();

    return () => {
      alive = false;
    };
  }, [plantId, router]);

  // 선택 즉시 다음으로 넘어간다. 확인 버튼을 두지 않는다.
  function choose(option: string) {
    if (!question || loading) return;

    const next = [...answers, { question: question.question, answer: option }];
    setAnswers(next);
    setQuestion(null);
    step(next);
  }

  /** 답변을 보내고 다음 질문이나 결론을 받는다. 실패하면 같은 답변으로 다시 부를 수 있다. */
  async function step(next: DiagnosisAnswer[]) {
    if (!plantId) return;

    setLoading(true);
    setError(null);

    try {
      const data = await postDiagnose(plantId, next, requestedAt);

      if (handOff(router, plantId, data, next)) return;

      if (data.question) setQuestion(data.question);
    } catch (e) {
      setError(message(e));
    } finally {
      setLoading(false);
    }
  }

  if (!plantId) {
    return (
      <PageShell>
        <SectionTitle as="h1">어떤 식물을 진단할까요?</SectionTitle>
        <p className="mt-2 text-sm leading-relaxed text-soft">
          상태가 걱정되는 식물을 고르면 카메라가 찍은 최근 사진과 센서 기록으로 원인을 찾아드려요.
          카메라 사진이 없으면 몇 가지 질문을 드려요.
        </p>
        <PlantPicker />
      </PageShell>
    );
  }

  const current = Math.min(answers.length + 1, TOTAL);
  const concluding = answers.length >= TOTAL;
  // 첫 응답 전에는 카메라 진단인지 문답인지 아직 모른다. 진행 막대는 질문이 온 뒤에만
  const asking = answers.length > 0 || question !== null;

  return (
    <PageShell className="max-w-2xl">
      <BackLink href={`/plants/${plantId}`} label="나가기" />

      {asking && <div className="mt-6 flex items-center gap-4">
        <div className="h-0.5 flex-1 bg-hair">
          <div
            className="h-0.5 bg-ink transition-[width] duration-300"
            style={{ width: `${(current / TOTAL) * 100}%` }}
          />
        </div>
        <p className="shrink-0 font-mono text-xs text-soft">
          {current} / {TOTAL}
        </p>
      </div>}

      {error && (
        <>
          <ErrorMessage className="mt-8">{error}</ErrorMessage>
          <Button
            variant="link"
            size="sm"
            className="mt-3"
            onClick={() => step(answers)}
          >
            다시 시도
          </Button>
        </>
      )}

      {loading && !error && (
        <Loading
          className="mt-8"
          label={
            stage === "sent"
              ? "요청 전달됨 · 기기가 확인하는 중..."
              : stage === "shooting"
              ? "기기가 사진을 찍는 중..."
              : concluding
              ? "원인을 정리하는 중..."
              : asking
                ? "질문을 고르는 중..."
                : "AI가 사진과 센서 기록으로 판단하는 중..."
          }
        />
      )}

      {question && !loading && (
        <>
          <SectionTitle as="h1" className="mt-8">
            {question.question}
          </SectionTitle>
          <p className="mt-2 text-sm text-soft">{question.why}</p>

          <div className="mt-7 border-t border-hair">
            {question.options.map((option) => (
              <button
                key={option}
                type="button"
                onClick={() => choose(option)}
                className="w-full border-b border-hair py-3.5 text-left text-sm text-ink transition-colors hover:underline hover:underline-offset-4"
              >
                {option}
              </button>
            ))}
          </div>
        </>
      )}
    </PageShell>
  );
}

/** 진단 탭으로 바로 들어왔을 때. 다른 화면으로 보내지 않고 여기서 고르게 한다. */
function PlantPicker() {
  // null = 아직 불러오는 중
  const [plants, setPlants] = useState<Plant[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;

    (async () => {
      try {
        const res = await apiFetch("/api/plants");
        const data = await res.json();

        if (!alive) return;

        if (!res.ok) {
          setError(data.error ?? "목록을 불러오지 못했습니다.");
          return;
        }

        setPlants(data as Plant[]);
      } catch (e) {
        if (alive) {
          setError(e instanceof Error ? e.message : "목록을 불러오지 못했습니다.");
        }
      }
    })();

    return () => {
      alive = false;
    };
  }, []);

  if (error) return <ErrorMessage className="mt-8">{error}</ErrorMessage>;
  if (!plants) return <Loading className="mt-8" />;

  if (plants.length === 0) {
    return (
      <div className="mt-8">
        <EmptyState
          title="진단할 식물이 없어요"
          description="식물을 먼저 등록하면 그 식물의 사진과 함께 진단해 드립니다."
          action={<Button href="/plants/new">식물 추가</Button>}
        />
      </div>
    );
  }

  // /plants 와 같은 카드와 그리드. 배지만 물주기 대신 진단으로 바꾼다.
  return (
    <div className="mt-8 grid gap-x-7 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
      {plants.map((plant) => (
        <PlantCard
          key={plant.id}
          plant={plant}
          href={`/diagnose?plantId=${plant.id}`}
          aside={<span className="shrink-0 text-xs text-soft">진단하기</span>}
        />
      ))}
    </div>
  );
}

function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link
      href={href}
      className="text-sm text-soft transition-colors hover:text-ink"
    >
      ← {label}
    </Link>
  );
}
