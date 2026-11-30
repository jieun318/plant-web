"use client";

import { useEffect, useRef, useState } from "react";
import { buttonClass } from "@/components/ui/Button";
import { apiFetch } from "@/lib/api";
import type { DeviceOption } from "@/types";

// 식물 추가 1단계의 "카메라로 찍기" — 연결된 기기가 켜져 있을 때.
// 기기에게 지금 한 장 찍어 달라고 요청하고, 온 사진으로 판별한다.
// 찍은 사진은 그 기기가 지켜보는 식물의 관찰 사진으로 남지 않는다 (lib/capture.ts).

/** 기기가 사진을 올리기를 기다리는 최대 시간. 진단 버튼과 같다 */
const WAIT_MS = 60_000;
/** 사진이 왔는지 확인하는 간격 */
const CHECK_MS = 1_000;

export const NO_RESPONSE = "연결된 기기가 응답하지 않아요. 사진 파일을 올려 주세요.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Phase = "idle" | "sent" | "shooting" | "judging";

const LABEL: Record<Phase, string> = {
  idle: "카메라로 찍기",
  sent: "요청 전달됨 · 기기 확인 중...",
  shooting: "기기가 사진을 찍는 중...",
  judging: "AI가 판별하는 중...",
};

/** 화분 이름으로 부른다. 연결된 식물을 모르면 기기 이름 */
const deviceLabel = (d: DeviceOption) => (d.plantName ? `${d.plantName} 화분` : d.name);

type Props = {
  /** 켜져 있는 기기들. 하나 이상이어야 이 버튼을 쓴다 */
  devices: DeviceOption[];
  /** 사진이 오면 부른다. 사진 고르기와 같은 판별 흐름을 탄다 */
  onPhoto: (file: File) => void;
  /** 판별 중 */
  busy?: boolean;
};

export default function DeviceShooter({ devices, onPhoto, busy = false }: Props) {
  const [selected, setSelected] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const device = devices.find((d) => d.id === selected) ?? devices[0];
  // 판별이 끝나면(실패해서 이 화면에 남았으면) 다시 누를 수 있게
  const shown: Phase = phase === "judging" && !busy ? "idle" : phase;
  const working = shown !== "idle" || busy;

  async function shoot() {
    if (working) return;

    setNotice(null);
    setPhase("sent");
    const started = performance.now();

    try {
      const res = await apiFetch(`/api/devices/${device.id}/capture`, { method: "POST" });
      const data = await res.json();

      if (!res.ok || data.status !== "requested") {
        setNotice(res.ok ? NO_RESPONSE : (data.error ?? NO_RESPONSE));
        setPhase("idle");
        return;
      }

      const url = `/api/devices/${device.id}/capture?request=${encodeURIComponent(data.requestId)}`;
      const deadline = Date.now() + WAIT_MS;

      while (Date.now() < deadline && alive.current) {
        await sleep(CHECK_MS);

        let reply: Response;
        try {
          reply = await apiFetch(url);
        } catch {
          continue; // 한 번 못 물어봐도 다음 차례에 다시 본다
        }

        if (reply.status === 202) {
          const { stage } = (await reply.json()) as { stage?: Phase };
          if (alive.current && (stage === "sent" || stage === "shooting")) setPhase(stage);
          continue;
        }
        if (reply.status !== 200) continue;

        const blob = await reply.blob();
        if (!alive.current) return;

        console.info(`[기기 촬영] 사진 받기까지 ${((performance.now() - started) / 1000).toFixed(1)}s`);
        setPhase("judging");
        onPhoto(new File([blob], "device.jpg", { type: blob.type || "image/jpeg" }));
        return;
      }

      if (alive.current) {
        setNotice(NO_RESPONSE);
        setPhase("idle");
      }
    } catch {
      if (alive.current) {
        setNotice(NO_RESPONSE);
        setPhase("idle");
      }
    }
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <button
        type="button"
        onClick={shoot}
        disabled={working}
        className={buttonClass("primary", "md")}
      >
        {busy && shown === "idle" ? "판별 중..." : LABEL[shown]}
      </button>

      <p className="text-xs text-soft">
        연결된 기기(
        {devices.length > 1 ? (
          // 기기가 여럿이면 어느 기기로 찍을지 고른다
          <select
            value={device.id}
            onChange={(e) => setSelected(e.target.value)}
            disabled={working}
            aria-label="찍을 기기"
            className="bg-transparent text-xs text-ink underline underline-offset-2"
          >
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {deviceLabel(d)}
              </option>
            ))}
          </select>
        ) : (
          deviceLabel(device)
        )}
        )로 찍어요
      </p>

      {notice && <p className="text-xs leading-relaxed text-soft">{notice}</p>}
    </div>
  );
}
