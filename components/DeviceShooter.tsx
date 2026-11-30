"use client";

import { useEffect, useRef, useState } from "react";
import { buttonClass } from "@/components/ui/Button";
import { apiFetch } from "@/lib/api";
import type { DeviceOption } from "@/types";

// 식물 추가 1단계의 "기기 카메라로 찍기".
// PC·라즈베리파이 브라우저에서는 "카메라로 찍기" 가 파일 선택 창만 연다.
// 대신 연결해 둔 관찰 기기에게 지금 한 장 찍어 달라고 요청하고, 온 사진으로 판별한다.
// 찍은 사진은 그 기기가 지켜보는 식물의 관찰 사진으로 남지 않는다 (lib/capture.ts).

/** 기기가 사진을 올리기를 기다리는 최대 시간. 진단 버튼과 같다 */
const WAIT_MS = 60_000;
const CHECK_MS = 3_000;

const NO_RESPONSE = "연결된 기기가 응답하지 않아요. 사진을 직접 올려 주세요.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Props = {
  /** 사진이 오면 부른다. 사진 고르기와 같은 판별 흐름을 탄다 */
  onPhoto: (file: File) => void;
  /** 판별 중일 때 */
  disabled?: boolean;
};

export default function DeviceShooter({ onPhoto, disabled = false }: Props) {
  // null = 아직 불러오는 중
  const [devices, setDevices] = useState<DeviceOption[] | null>(null);
  const [selected, setSelected] = useState("");
  const [capturing, setCapturing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;

    (async () => {
      try {
        const res = await apiFetch("/api/devices");
        const data = res.ok ? ((await res.json()) as DeviceOption[]) : [];
        if (alive.current) setDevices(data);
      } catch {
        // 목록을 못 불러오면 이 버튼만 숨긴다. 사진 올리기는 그대로 된다
        if (alive.current) setDevices([]);
      }
    })();

    return () => {
      alive.current = false;
    };
  }, []);

  // 기기가 하나도 없으면 아무것도 보이지 않는다 (폰에서 쓰는 사람에게는 필요 없는 안내다)
  if (!devices || devices.length === 0) return null;

  const online = devices.filter((d) => d.online);

  if (online.length === 0) {
    return <p className="mt-4 text-xs leading-relaxed text-soft">{NO_RESPONSE}</p>;
  }

  const deviceId = online.some((d) => d.id === selected) ? selected : online[0].id;

  async function shoot() {
    if (capturing || disabled) return;

    setNotice(null);
    setCapturing(true);

    try {
      const res = await apiFetch(`/api/devices/${deviceId}/capture`, { method: "POST" });
      const data = await res.json();

      if (!res.ok || data.status !== "requested") {
        setNotice(res.ok ? NO_RESPONSE : (data.error ?? NO_RESPONSE));
        return;
      }

      const url = `/api/devices/${deviceId}/capture?request=${encodeURIComponent(data.requestId)}`;
      const deadline = Date.now() + WAIT_MS;

      while (Date.now() < deadline && alive.current) {
        await sleep(CHECK_MS);

        let photo: Response;
        try {
          photo = await apiFetch(url);
        } catch {
          continue; // 한 번 못 물어봐도 다음 차례에 다시 본다
        }

        if (photo.status !== 200) continue;

        const blob = await photo.blob();
        if (!alive.current) return;
        onPhoto(new File([blob], "device.jpg", { type: blob.type || "image/jpeg" }));
        return;
      }

      if (alive.current) setNotice(NO_RESPONSE);
    } catch {
      if (alive.current) setNotice(NO_RESPONSE);
    } finally {
      if (alive.current) setCapturing(false);
    }
  }

  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
        {/* 기기가 여럿이면 어느 기기로 찍을지 고른다 */}
        {online.length > 1 && (
          <select
            value={deviceId}
            onChange={(e) => setSelected(e.target.value)}
            disabled={capturing || disabled}
            aria-label="찍을 기기"
            className="border-b border-hair bg-transparent py-1 text-sm text-ink"
          >
            {online.map((d) => (
              <option key={d.id} value={d.id}>
                {d.plantName ? `${d.name} · ${d.plantName}` : d.name}
              </option>
            ))}
          </select>
        )}

        <button
          type="button"
          onClick={shoot}
          disabled={capturing || disabled}
          className={buttonClass("link", "md")}
        >
          {capturing ? "기기가 사진을 찍는 중... (최대 1분)" : "기기 카메라로 찍기"}
        </button>
      </div>

      {notice && <p className="text-xs leading-relaxed text-soft">{notice}</p>}
    </div>
  );
}
