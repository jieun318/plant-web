"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "./api";
import type { DeviceOption } from "@/types";

// "지금 이 화면을 보고 있어요" 를 서버에 알린다. 그동안 기기는 2초마다 촬영 요청을 확인하고
// 카메라를 켜 둔다 (빠른 모드). 그래서 버튼을 누르면 거의 바로 찍힌다.
//
// Vercel 무료 한도를 지키려고 빠른 모드가 끝없이 이어지지 않게 한다.
//   - 탭이 보일 때만 알린다
//   - 5분 동안 손대지 않은 화면은 알리지 않는다. 서버는 45초 뒤 빠른 모드를 끈다
//   - 다시 손대면 바로 다시 알린다

const BEAT_MS = 15_000;
const IDLE_MS = 5 * 60_000;
const ACTIVITY = ["pointerdown", "keydown", "scroll", "touchstart"] as const;

type Options = {
  /** 식물 페이지면 그 식물의 기기만. 없으면(등록 화면) 내 기기 전부 */
  plantId?: string;
  enabled?: boolean;
};

/** 알린 기기 목록(켜져 있는지 포함)을 돌려준다. null = 아직 모름 */
export function useDeviceWatch({ plantId, enabled = true }: Options): DeviceOption[] | null {
  const [devices, setDevices] = useState<DeviceOption[] | null>(null);

  useEffect(() => {
    if (!enabled) return;

    let alive = true;
    let lastActive = Date.now();
    let lastBeat = 0;

    async function beat() {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastActive > IDLE_MS) return;

      lastBeat = Date.now();
      try {
        const res = await apiFetch("/api/devices", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(plantId ? { plantId } : {}),
        });
        const list = res.ok ? ((await res.json()) as DeviceOption[]) : [];
        if (alive) setDevices(list);
      } catch {
        // 못 알려도 화면은 그대로 쓴다. 기기 촬영만 느려진다
        if (alive) setDevices((prev) => prev ?? []);
      }
    }

    function active() {
      if (document.visibilityState !== "visible") return;
      const wasIdle = Date.now() - lastActive > IDLE_MS;
      lastActive = Date.now();
      // 오래 손대지 않다가 돌아왔으면 다음 차례를 기다리지 않고 바로 알린다
      if (wasIdle || Date.now() - lastBeat > BEAT_MS) beat();
    }

    beat();
    const timer = setInterval(beat, BEAT_MS);
    ACTIVITY.forEach((e) => window.addEventListener(e, active, { passive: true }));
    document.addEventListener("visibilitychange", active);

    return () => {
      alive = false;
      clearInterval(timer);
      ACTIVITY.forEach((e) => window.removeEventListener(e, active));
      document.removeEventListener("visibilitychange", active);
    };
  }, [plantId, enabled]);

  return devices;
}
