-- 흙 수분 센서 (2026-11-16)
--
-- Supabase 대시보드 > SQL Editor 에 통째로 붙여넣고 실행한다.
-- 여러 번 실행해도 안전하다 (if not exists).
-- 웹을 새로 배포하기 전에 먼저 실행할 것. 컬럼이 없으면 기록 저장이 실패한다.
--
-- 무엇이 바뀌나
-- 1. sensor_readings.soil_moisture — 흙 수분 %. 공기 중 0%, 물속 100% 로 보정한 값
-- 2. identifications / plants 의 water_need — 이 식물이 물을 얼마나 좋아하는지
--      low    건조형 (다육·선인장) — 흙이 거의 다 마른 뒤에 준다
--      medium 보통   (몬스테라·고무나무) — 겉흙이 마르면 준다
--      high   촉촉형 (고사리·칼라데아) — 흙이 늘 촉촉해야 한다
--    판별할 때 AI 가 정한다. 물 줄 때를 가르는 흙 수분 기준이 이 값에 따라 달라진다.
--    예전에 등록한 식물은 비어 있고, 그때는 보통으로 본다.


-- ── 1. sensor_readings — 흙 수분 ──────────────────────────────────
-- 흙 수분 센서가 없는 기기는 비워 둔다. 온습도 기록은 그대로 받는다.
alter table sensor_readings add column if not exists soil_moisture integer
  check (soil_moisture between 0 and 100);


-- ── 2. 물을 좋아하는 정도 ──────────────────────────────────────────
alter table identifications add column if not exists water_need text
  check (water_need in ('low', 'medium', 'high'));

alter table plants add column if not exists water_need text
  check (water_need in ('low', 'medium', 'high'));
