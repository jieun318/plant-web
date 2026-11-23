-- 관찰 근거 남기기 (2026-10-16)
--
-- Supabase 대시보드 > SQL Editor 에 통째로 붙여넣고 실행한다.
-- 여러 번 실행해도 안전하다 (if not exists).
--
-- 왜 필요한가
-- 지금까지는 상태(좋음/주의/확인 필요)와 코멘트만 남아서, 그 판정이 무엇을 보고
-- 나왔는지 나중에 확인할 수 없었다. 판정에 쓴 재료를 같이 남긴다.
--
--   prev_date       비교한 전날 사진의 날짜. 비교할 사진이 없었으면 null
--   prev_photo_url  비교한 전날 사진
--   visible_change  AI 가 사진에서 눈에 띄는 변화를 봤는지. 코멘트를 못 받았으면 null
--   streak          그날로 끝나는 연속 이탈 일수 (규칙 판정의 근거)
--   reading_count   하루 평균에 쓴 측정 수
--
-- 이 파일 전에 만든 일지는 모두 null 이다. 화면은 null 이면 근거 줄을 숨긴다.

alter table daily_observations add column if not exists prev_date      date;
alter table daily_observations add column if not exists prev_photo_url text;
alter table daily_observations add column if not exists visible_change boolean;
alter table daily_observations add column if not exists streak         integer;
alter table daily_observations add column if not exists reading_count  integer;
