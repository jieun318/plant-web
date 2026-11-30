"""식물집사 관찰 기기.

10분마다 온습도(+ 흙 수분)를 재고, 정해진 시각에 사진을 찍어 서버로 보낸다.
웹에서 진단 버튼이나 식물 추가의 "카메라로 찍기" 를 누르면 요청을 받아 바로 한 장 찍어 보낸다.
평소에는 10초마다, 누가 그 화면을 보고 있으면 2초마다 요청을 확인하고 카메라를 켜 둔다.
흙 수분 센서(ADS1115 A0)가 없으면 온습도만 보낸다.
서버 주소와 토큰은 같은 폴더의 .env 에서 읽는다.

네트워크가 끊기면 보내지 못한 것을 pending/ 에 쌓아두고, 연결되면 다시 보낸다.
서버는 (기기, 시각)이 같은 기록을 한 줄로 합치므로 중복 전송은 문제가 되지 않는다.

    python3 observer.py

설치와 자동 실행은 README.md 를 볼 것.
"""

import json
import os
import shutil
import statistics
import sys
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path

import requests

HERE = Path(__file__).resolve().parent
PENDING = HERE / "pending"
PENDING_READINGS = PENDING / "readings.jsonl"
PENDING_PHOTOS = PENDING / "photos"

# 한 번에 보내는 측정 수. 서버가 받는 최대치와 맞춘다.
BATCH = 300

# 한 번 잴 때 센서를 이만큼 읽어 중앙값을 쓴다. 한두 번 튄 값은 중앙값에서 걸러진다.
SENSOR_SAMPLES = 5
# DHT11 은 읽기 실패가 잦다. 실패까지 셈해서 이 횟수 안에 SAMPLES 개를 모은다.
SENSOR_TRIES = 12
# 이보다 적게 모이면 그 차례는 믿지 않고 건너뛴다
SENSOR_MIN_SAMPLES = 3
# DHT11 은 1초에 한 번보다 자주 읽으면 실패한다
SENSOR_WAIT = 2

# 센서가 낼 수 없는 값. 배선이 흔들리거나 신호가 깨지면 이런 값이 나온다.
# 습도는 DHT11 의 보증 범위(20~90%)보다 넓게 둔다. 건조한 방을 알려주는 게 목적이라
# 범위 밖이라고 버리면 정작 알려야 할 날의 기록이 사라진다.
TEMP_VALID = (0, 50)
HUMIDITY_VALID = (1, 99)

# 서버는 30일 넘은 기록을 받지 않는다 (lib/device.ts). 그보다 오래 쌓인 것은 정리한다.
PENDING_MAX_DAYS = 30


def load_env() -> dict:
    """.env 를 읽는다. KEY=value 한 줄씩, # 로 시작하면 주석."""
    values = {}
    path = HERE / ".env"

    if not path.exists():
        sys.exit(".env 가 없습니다. .env.example 을 복사해 값을 채우세요.")

    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip().strip('"').strip("'")

    for key in ("SERVER_URL", "PLANT_TOKEN"):
        if not values.get(key):
            sys.exit(f".env 의 {key} 가 비어 있습니다.")

    return values


ENV = load_env()
SERVER = ENV["SERVER_URL"].rstrip("/")
TOKEN = ENV["PLANT_TOKEN"]
INTERVAL_MIN = int(ENV.get("READ_INTERVAL_MIN", "10"))
PHOTO_HOURS = [int(h) for h in ENV.get("PHOTO_HOURS", "10,12,14,16").split(",") if h.strip()]
SENSOR_PIN = ENV.get("SENSOR_PIN", "D4")
# 보정값. 옆에 둔 온습도계와 비교해 차이만큼 넣는다 (README 의 "보정" 참고)
TEMP_OFFSET = float(ENV.get("TEMP_OFFSET", "0"))
HUMIDITY_OFFSET = float(ENV.get("HUMIDITY_OFFSET", "0"))

# 흙 수분 센서 보정값(V). 센서를 공기 중에 둔 값이 0%, 물에 흰 선까지 담근 값이 100%.
# 센서마다 다르니 soil.py 로 재서 .env 에 적는다. 아래는 2026-11-16 실습실에서 잰 값.
SOIL_DRY_V = float(ENV.get("SOIL_DRY_V", "2.45"))
SOIL_WET_V = float(ENV.get("SOIL_WET_V", "1.21"))
SOIL_SAMPLES = 5

HEADERS = {"Authorization": f"Bearer {TOKEN}"}

# 웹(진단 버튼, 식물 추가의 "카메라로 찍기")이 남긴 촬영 요청을 이 간격(초)으로 확인한다.
# 평소 10초면 하루 8,640번 (한 달 약 26만 번) — Vercel 무료 한도(월 100만 번) 안이다.
# 5초 아래로 내리지 말 것. 서버 쪽 lib/capture.ts 의 DEVICE_POLL_SEC 와 맞춘다.
CAPTURE_POLL_SEC = max(5, min(10, int(ENV.get("CAPTURE_POLL_SEC", "10"))))

# 누가 등록 화면이나 식물 페이지를 보고 있으면 서버가 fast 로 알려준다. 그동안만 2초마다 확인한다.
# 웹은 5분 동안 손대지 않은 화면은 알리지 않고, 서버는 45초 뒤 fast 를 끈다.
# 화면 하나를 방치해도 빠른 모드는 6분이 안 된다 (2초 × 6분 = 약 180번).
FAST_POLL_SEC = 2

# 빠른 모드 동안 카메라를 켜 둔다. 켜는 데 1~2초, 노출 잡는 데 1초가 들어서
# 켜 둔 카메라로 찍으면 버튼을 누른 뒤 1초 안에 찍힌다. 0 이면 매번 켜고 끈다.
KEEP_CAMERA_WARM = ENV.get("KEEP_CAMERA_WARM", "1") != "0"

# 요청 사진(판별·진단용). 크기는 정시 사진과 같은 1280×960 (긴 변 1280 — 판별에 충분하다).
# 정시 사진은 그대로 두고 요청 사진만 압축을 조금 더 해서 업로드를 줄인다.
REQUEST_JPEG_QUALITY = 85
# 카메라를 새로 켜서 요청 사진을 찍을 때 노출이 잡히기를 기다리는 시간.
# 정시 사진(2초)보다 짧다. 빠른 모드에서는 켜 둔 카메라를 써서 이 대기도 없다.
REQUEST_SETTLE_SEC = 1

PHOTO_SIZE = (1280, 960)

# 정시 촬영과 요청 촬영이 겹쳐도 카메라는 한 번에 하나만 연다
CAMERA_LOCK = threading.Lock()


def log(*parts) -> None:
    """systemd 로그에 시각과 함께 남긴다."""
    print(datetime.now().strftime("%m-%d %H:%M:%S"), *parts, flush=True)


# ── 센서 ────────────────────────────────────────────────────────────
def is_valid(temperature, humidity) -> bool:
    return (
        temperature is not None
        and humidity is not None
        and TEMP_VALID[0] <= temperature <= TEMP_VALID[1]
        and HUMIDITY_VALID[0] <= humidity <= HUMIDITY_VALID[1]
    )


def read_sensor() -> tuple[int, int] | None:
    """DHT11 온습도. 여러 번 읽어 중앙값에 보정값을 더한다. 실패하면 None.

    1) 읽기 실패는 다시 읽는다 (DHT11 은 원래 자주 실패한다)
    2) 센서가 낼 수 없는 값은 버린다
    3) 남은 값의 중앙값을 쓴다 — 한두 번 튄 값은 여기서 걸러진다
    4) 보정값을 더하고 정수로 보낸다 (DHT11 의 해상도가 1 단위다)
    """
    import adafruit_dht
    import board

    # 파이 5 에서는 pulseio 로 읽으면 실패한다
    sensor = adafruit_dht.DHT11(getattr(board, SENSOR_PIN), use_pulseio=False)
    temps: list[float] = []
    humidities: list[float] = []
    failed = 0
    rejected = 0

    try:
        for _ in range(SENSOR_TRIES):
            if len(temps) >= SENSOR_SAMPLES:
                break
            try:
                temperature = sensor.temperature
                humidity = sensor.humidity
                if is_valid(temperature, humidity):
                    temps.append(temperature)
                    humidities.append(humidity)
                else:
                    rejected += 1
            except RuntimeError:
                failed += 1
            time.sleep(SENSOR_WAIT)
    finally:
        sensor.exit()

    if len(temps) < SENSOR_MIN_SAMPLES:
        log(f"센서 값이 모자랍니다 (성공 {len(temps)} · 실패 {failed} · 버림 {rejected})")
        return None

    temperature = statistics.median(temps) + TEMP_OFFSET
    humidity = statistics.median(humidities) + HUMIDITY_OFFSET

    if failed or rejected:
        log(f"센서 {len(temps)}회 사용 (실패 {failed} · 버림 {rejected})")

    return round(temperature), max(0, min(100, round(humidity)))


def read_soil() -> int | None:
    """흙 수분 %. 정전용량식 센서 → ADS1115 A0 (I2C). 센서가 없거나 못 읽으면 None."""
    try:
        import board
        from adafruit_ads1x15 import ADS1115, AnalogIn, ads1x15

        channel = AnalogIn(ADS1115(board.I2C()), ads1x15.Pin.A0)
        # 한 번 읽으면 조금씩 튄다. 몇 번 읽어 평균을 낸다.
        volts = sum(channel.voltage for _ in range(SOIL_SAMPLES)) / SOIL_SAMPLES
    except Exception as e:
        log("흙 수분 읽기 실패:", e)
        return None

    # 마를수록 전압이 높다. 공기(0%) ~ 물(100%) 사이 어디인지로 바꾼다.
    percent = (SOIL_DRY_V - volts) / (SOIL_DRY_V - SOIL_WET_V) * 100
    return max(0, min(100, round(percent)))


def take_photo(path: Path) -> bool:
    """정시 사진. 카메라를 켜서 한 장 찍어 path 에 저장한다. 화질은 예전 그대로."""
    from picamera2 import Picamera2

    camera = Picamera2()

    try:
        camera.configure(camera.create_still_configuration(main={"size": PHOTO_SIZE}))
        camera.start()
        # 밝기와 초점이 잡힐 시간을 준다
        time.sleep(2)
        camera.capture_file(str(path))
        return True
    except Exception as e:
        log("사진 촬영 실패:", e)
        return False
    finally:
        camera.close()


# 빠른 모드 동안 켜 둔 카메라. CAMERA_LOCK 을 잡고서만 만진다.
_warm_camera = None


def open_camera(settle_sec: float):
    """카메라를 켜고 노출이 잡히기를 기다린다. 요청 사진용 압축률을 맞춰 둔다."""
    from picamera2 import Picamera2

    camera = Picamera2()
    try:
        camera.configure(camera.create_still_configuration(main={"size": PHOTO_SIZE}))
        camera.options["quality"] = REQUEST_JPEG_QUALITY
        camera.start()
        time.sleep(settle_sec)
        return camera
    except Exception:
        camera.close()
        raise


def warm_up() -> None:
    """빠른 모드에 들어가면 카메라를 켜 둔다. 이미 켜져 있으면 그대로. CAMERA_LOCK 안에서 부른다."""
    global _warm_camera
    if _warm_camera is not None or not KEEP_CAMERA_WARM:
        return

    try:
        _warm_camera = open_camera(REQUEST_SETTLE_SEC)
        log("빠른 모드 · 카메라 켜 둠")
    except Exception as e:
        log("카메라를 켜 두지 못했습니다 — 요청이 오면 그때 켭니다:", e)
        _warm_camera = None


def cool_down() -> None:
    """켜 둔 카메라를 끈다. 정시 촬영 전과 빠른 모드가 끝날 때. CAMERA_LOCK 안에서 부른다."""
    global _warm_camera
    if _warm_camera is None:
        return

    try:
        _warm_camera.close()
    except Exception as e:
        log("카메라 끄기 실패:", e)
    _warm_camera = None
    log("카메라 끔")


def shoot_request(path: Path) -> str | None:
    """요청 사진을 찍는다. 켜 둔 카메라가 있으면 바로, 없으면 켜서. 어떻게 찍었는지 돌려준다.

    CAMERA_LOCK 안에서 부른다. 실패하면 None.
    """
    if _warm_camera is not None:
        try:
            _warm_camera.capture_file(str(path))
            return "켜 둔 카메라"
        except Exception as e:
            log("켜 둔 카메라로 찍지 못했습니다 — 다시 켭니다:", e)
            cool_down()

    camera = None
    try:
        camera = open_camera(REQUEST_SETTLE_SEC)
        camera.capture_file(str(path))
        return "카메라 켜서"
    except Exception as e:
        log("사진 촬영 실패:", e)
        return None
    finally:
        if camera is not None:
            camera.close()


# ── 보내기 ──────────────────────────────────────────────────────────
# 보낸 결과
#   OK    받았다
#   RETRY 나중에 다시 보낸다 — 네트워크, 서버 오류, 인증 실패
#   DROP  다시 보내도 받지 않는다 — 형식이 틀렸거나 너무 오래된 기록
# 인증 실패(401)를 RETRY 로 두는 이유: 웹에서 새 코드를 발급해도 같은 식물이다.
# .env 를 고치고 다시 켜면 쌓아둔 기록이 그 식물로 들어간다.
OK, RETRY, DROP = "ok", "retry", "drop"


def result_of(res: requests.Response, what: str) -> str:
    if res.ok:
        return OK

    if res.status_code == 401:
        log(f"{what} 기기 인증 실패(401). .env 의 PLANT_TOKEN 을 확인하세요.")
        return RETRY

    if res.status_code in (400, 413):
        log(f"{what} 서버가 받지 않음({res.status_code}) — 버립니다:", res.text[:200])
        return DROP

    log(f"{what} 전송 실패:", res.status_code, res.text[:200])
    return RETRY


def send_readings(items: list[dict]) -> str:
    try:
        res = requests.post(
            f"{SERVER}/api/device/readings",
            headers={**HEADERS, "Content-Type": "application/json"},
            json={"readings": items},
            timeout=20,
        )
    except requests.RequestException as e:
        log("전송 실패(네트워크):", e)
        return RETRY

    return result_of(res, "온습도")


def send_photo(path: Path, captured_at: str) -> str:
    try:
        with path.open("rb") as file:
            res = requests.post(
                f"{SERVER}/api/device/snapshots",
                headers=HEADERS,
                files={"photo": (path.name, file, "image/jpeg")},
                data={"capturedAt": captured_at},
                timeout=60,
            )
    except requests.RequestException as e:
        log("사진 전송 실패(네트워크):", e)
        return RETRY

    return result_of(res, "사진")


# ── 못 보낸 것 쌓아두기 ─────────────────────────────────────────────
def queue_reading(item: dict) -> None:
    PENDING.mkdir(exist_ok=True)
    with PENDING_READINGS.open("a", encoding="utf-8") as file:
        file.write(json.dumps(item) + "\n")


def queue_photo(path: Path, captured_at: str) -> None:
    PENDING_PHOTOS.mkdir(parents=True, exist_ok=True)
    # 파일 이름에 찍은 시각을 담아둔다. 보낼 때 그대로 쓴다.
    safe = captured_at.replace(":", "-")
    shutil.move(str(path), str(PENDING_PHOTOS / f"{safe}.jpg"))


def too_old(iso: str) -> bool:
    """서버가 받지 않을 만큼 오래된 기록인지. 시각을 못 읽으면 오래된 것으로 본다."""
    try:
        at = datetime.fromisoformat(iso)
        return datetime.now().astimezone() - at > timedelta(days=PENDING_MAX_DAYS)
    except (TypeError, ValueError):
        # 문자열이 아니거나, 시간대가 없어 비교할 수 없는 시각
        return True


def flush_pending() -> None:
    """연결이 돌아오면 쌓아둔 것을 보낸다. 받았거나 버릴 것만 지운다.

    서버가 거절한 묶음(DROP)이 맨 앞에 남아 있으면 그 뒤가 영영 못 나간다.
    그래서 RETRY 일 때만 멈추고, DROP 은 지우고 다음으로 넘어간다.
    """
    if PENDING_READINGS.exists():
        lines = []
        for line in PENDING_READINGS.read_text(encoding="utf-8").splitlines():
            try:
                if line.strip() and not too_old(json.loads(line)["measuredAt"]):
                    lines.append(line)
            except (ValueError, KeyError):
                pass  # 깨진 줄은 버린다

        while lines:
            batch = [json.loads(l) for l in lines[:BATCH]]
            result = send_readings(batch)
            if result == RETRY:
                break

            lines = lines[BATCH:]
            if result == OK:
                log(f"쌓아둔 측정 {len(batch)}건 전송")

        if lines:
            PENDING_READINGS.write_text("\n".join(lines) + "\n", encoding="utf-8")
        else:
            PENDING_READINGS.unlink(missing_ok=True)

    if PENDING_PHOTOS.exists():
        for photo in sorted(PENDING_PHOTOS.glob("*.jpg")):
            captured_at = restore_time(photo.stem)

            if too_old(captured_at):
                photo.unlink(missing_ok=True)
                log("오래된 사진 정리:", captured_at)
                continue

            result = send_photo(photo, captured_at)
            if result == RETRY:
                break

            photo.unlink(missing_ok=True)
            if result == OK:
                log("쌓아둔 사진 전송:", captured_at)


def restore_time(stem: str) -> str:
    """파일 이름으로 바꿔둔 시각을 원래대로 돌린다."""
    date, _, rest = stem.partition("T")
    return f"{date}T{rest.replace('-', ':')}"


# ── 본체 ────────────────────────────────────────────────────────────
def now_iso() -> str:
    """시간대를 붙인 ISO 시각. 파이 시계가 한국 시간이어야 한다."""
    return datetime.now().astimezone().isoformat()


def do_reading() -> None:
    measured = read_sensor()
    measured_at = now_iso()

    if measured is None:
        log("센서를 읽지 못했습니다. 이번 차례는 건너뜁니다.")
        return

    temperature, humidity = measured
    item = {"temperature": temperature, "humidity": humidity, "measuredAt": measured_at}
    text = f"온습도 {temperature}°C {humidity}%"

    soil = read_soil()
    if soil is not None:
        item["soilMoisture"] = soil
        text += f" · 흙 {soil}%"

    result = send_readings([item])
    if result == OK:
        log(text)
    elif result == RETRY:
        queue_reading(item)
        log(f"{text} — 보관함에 쌓아둠")


def finish_photo(path: Path, captured_at: str, reason: str) -> str:
    """찍은 사진을 보낸다. 못 보내면 보관함에 쌓는다. 보낸 결과를 돌려준다."""
    result = send_photo(path, captured_at)
    if result == RETRY:
        queue_photo(path, captured_at)
        log(f"사진({reason}) — 보관함에 쌓아둠")
    else:
        path.unlink(missing_ok=True)
    return result


def do_photo() -> None:
    """정시 사진 (10·12·14·16시). 화질과 노출 대기는 예전 그대로."""
    # 정시 촬영(본 스레드)과 요청 촬영(확인 스레드)이 같은 카메라를 쓴다
    with CAMERA_LOCK:
        # 빠른 모드로 켜 둔 카메라가 있으면 끄고 정시 설정으로 새로 켠다
        cool_down()

        captured_at = now_iso()
        path = HERE / "latest.jpg"

        if not take_photo(path):
            return

        if finish_photo(path, captured_at, "정시") == OK:
            log("사진(정시) 전송")


def do_request_photo(age_ms) -> None:
    """요청 사진. 단계별 시간을 남긴다: 요청 알아채기 / 카메라 켜고 찍기 / 사진 처리·업로드."""
    noticed = f"{age_ms / 1000:.1f}s" if isinstance(age_ms, (int, float)) else "?"

    with CAMERA_LOCK:
        captured_at = now_iso()
        path = HERE / "request.jpg"

        started = time.monotonic()
        how = shoot_request(path)
        shot = time.monotonic()
        if how is None:
            return

        size_kb = path.stat().st_size // 1024
        result = finish_photo(path, captured_at, "요청")
        sent = time.monotonic()

    if result == OK:
        log(
            f"사진(요청) 전송 · 요청 알아채기 {noticed}"
            f" · 촬영 {shot - started:.1f}s ({how})"
            f" · 업로드 {sent - shot:.1f}s ({size_kb}KB)"
        )


# ── 촬영 요청 ───────────────────────────────────────────────────────
def check_capture() -> dict | None:
    """서버에 촬영 요청이 있는지 묻는다. 묻지 못했으면 None.

    응답: {"capture": 찍을 요청이 있다, "fast": 누가 화면을 보고 있다, "ageMs": 요청이 남은 지 몇 ms}
    이 요청이 기기의 "마지막 연결 시각" 도 갱신한다. 웹은 그것으로 기기가 켜져 있는지 안다.
    """
    try:
        res = requests.get(f"{SERVER}/api/device/capture", headers=HEADERS, timeout=10)
    except requests.RequestException:
        return None

    if not res.ok:
        return None

    try:
        data = res.json()
    except ValueError:
        return None

    return data if isinstance(data, dict) else None


def watch_capture_requests() -> None:
    """촬영 요청을 확인하고, 있으면 바로 찍어 올린다.

    평소 CAPTURE_POLL_SEC(10초)마다, 누가 화면을 보고 있으면 FAST_POLL_SEC(2초)마다 묻는다.
    빠른 모드 동안은 카메라를 켜 두어 요청이 오면 바로 찍는다.
    측정(센서를 여러 번 읽느라 20초 넘게 걸린다)과 따로 돌아야 요청을 늦게 받지 않는다.
    사진이 올라가면 서버가 요청을 지운다. 그게 요청 완료 처리다.
    """
    reachable = True
    fast = False

    while True:
        try:
            status = check_capture()

            # 연결이 끊기거나 돌아올 때만 남긴다. 몇 초마다 같은 줄을 찍지 않는다.
            if (status is not None) != reachable:
                reachable = status is not None
                log("촬영 요청 확인 " + ("다시 연결됨" if reachable else "실패 — 계속 시도합니다"))

            now_fast = bool(status and status.get("fast"))
            if now_fast != fast:
                fast = now_fast
                log(f"빠른 모드 {'켜짐' if fast else '꺼짐'} · {FAST_POLL_SEC if fast else CAPTURE_POLL_SEC}초마다 확인")

            with CAMERA_LOCK:
                if fast:
                    warm_up()
                else:
                    cool_down()

            if status and status.get("capture"):
                do_request_photo(status.get("ageMs"))
        except Exception as e:
            # 이 스레드가 죽으면 요청을 영영 못 받는다. 무슨 일이 있어도 계속 돈다.
            log("촬영 요청 처리 실패:", e)

        time.sleep(FAST_POLL_SEC if fast else CAPTURE_POLL_SEC)


def main() -> None:
    log(f"관찰 시작 · 서버 {SERVER}")
    log(f"온습도 {INTERVAL_MIN}분 간격 · 사진 {PHOTO_HOURS} 시 · 촬영 요청 {CAPTURE_POLL_SEC}초(화면을 보는 중이면 {FAST_POLL_SEC}초)마다 확인")

    # 본 스레드가 끝나면(Ctrl+C) 같이 끝나도록 daemon 으로 둔다
    threading.Thread(target=watch_capture_requests, name="capture", daemon=True).start()

    last_reading_slot = None
    last_photo_hour = None

    while True:
        now = datetime.now()

        # 10분 간격의 경계마다 한 번씩 (같은 분에 두 번 재지 않는다)
        slot = now.replace(second=0, microsecond=0)
        slot = slot - timedelta(minutes=slot.minute % INTERVAL_MIN)

        if slot != last_reading_slot:
            last_reading_slot = slot
            do_reading()
            flush_pending()

        if now.hour in PHOTO_HOURS and last_photo_hour != (now.date(), now.hour):
            last_photo_hour = (now.date(), now.hour)
            do_photo()

        # 1분마다 깨어나 확인한다. 정확한 초는 중요하지 않다.
        time.sleep(30)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        log("종료")
