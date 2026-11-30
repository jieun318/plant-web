# 관찰 기기 (라즈베리파이)

식물 옆에 두고 10분마다 온습도를, 정해진 시각에 사진을 찍어 서버로 보낸다.
서버가 그걸 모아 하루 1회 관찰일지를 쓴다.

**서비스 롤 키를 넣지 않는다.** 기기에는 식물마다 발급한 코드(토큰) 하나만 들어간다.
코드가 새더라도 그 식물의 기록에만 영향이 있고, 웹에서 새로 발급하면 예전 코드는 못 쓴다.

---

## 1. 준비물

| 항목 | 메모 |
|---|---|
| 라즈베리파이 | 상시 전원. Raspberry Pi OS (Bookworm) 기준 |
| 카메라 모듈 | 보드에 맞는 리본 케이블. 매일 같은 각도로 찍어야 사진 비교가 된다 |
| DHT11 온습도 센서 | 정수 단위(±2°C, ±5%). 데이터 핀은 GPIO4 |
| 카메라 거치대 | 화분과 카메라를 고정 |

### 배선 (DHT11)

| 센서 | 파이 |
|---|---|
| VCC | 3.3V (1번 핀) |
| DATA | GPIO4 (7번 핀) |
| GND | GND (6번 핀) |

모듈형 DHT11 은 대개 풀업 저항이 붙어 있다. 없으면 VCC–DATA 사이에 10kΩ 을 넣는다.

---

## 2. 설치

```bash
# 카메라와 시간대 확인
sudo raspi-config     # Interface Options → Camera 켜기
sudo timedatectl set-timezone Asia/Seoul   # 시각이 기록의 기준이 된다

# 코드 받기
git clone <이 저장소 주소> ~/plant-web
cd ~/plant-web/pi

# 파이썬 준비 (picamera2 는 시스템에 이미 깔려 있어 --system-site-packages 를 쓴다)
python3 -m venv .venv --system-site-packages
.venv/bin/pip install -r requirements.txt

# 설정
cp .env.example .env
nano .env     # SERVER_URL 과 PLANT_TOKEN 을 채운다
```

`PLANT_TOKEN` 은 웹의 **식물 추가 → 3단계 기기 연결**에서 받은 코드다.
한 번만 보여주므로 그 화면에서 바로 붙여넣는다. 잃어버렸으면 **식물 수정 → 기기 → 새 코드 발급**.

---

## 3. 먼저 손으로 실행해 보기

```bash
cd ~/plant-web/pi
.venv/bin/python3 observer.py
```

```
09-28 14:20:01 관찰 시작 · 서버 https://plant-web-alpha.vercel.app
09-28 14:20:01 온습도 10분 간격 · 사진 [10, 12, 14, 16] 시 · 촬영 요청 10초마다 확인
09-28 14:20:04 온습도 23°C 52%
```

웹에서 **카메라 사진으로 진단하기**를 누르고 10초쯤 기다리면 아래 줄이 찍힌다.

```
09-28 14:21:10 촬영 요청 받음
09-28 14:21:14 사진(요청) 전송
```

웹의 관찰일지를 열면 기기 칸이 `기기 이름 · 1분 전` 으로 바뀐다.
확인했으면 `Ctrl+C` 로 멈춘다.

---

## 4. 부팅할 때 자동 실행 (systemd)

```bash
sudo cp ~/plant-web/pi/plant-observer.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now plant-observer

systemctl status plant-observer     # 잘 돌고 있는지
journalctl -u plant-observer -f     # 기록 보기
```

파일 경로가 다르면 `plant-observer.service` 의 `User`, `WorkingDirectory`, `ExecStart` 를 고친다.

---

## 5. 측정값을 믿을 수 있게 하는 것

DHT11 은 싸고 오차가 있는 센서다 (±2°C, ±5%). 한 번 읽은 값을 그대로 쓰지 않는다.

1. 한 차례에 **5번** 읽는다. 읽기 실패는 다시 읽는다 (최대 12번 시도)
2. 센서가 낼 수 없는 값(온도 0~50°C, 습도 1~99% 밖)은 버린다
3. 남은 값의 **중앙값**을 쓴다. 한두 번 튄 값은 여기서 걸러진다
4. 3개도 못 모으면 그 차례는 건너뛴다
5. `.env` 의 보정값을 더한다

### 보정

시중 디지털 온습도계를 센서 바로 옆에 두고 30분 이상 같이 둔다.
로그(`journalctl -u plant-observer -f`)의 값과 온습도계 값을 몇 번 비교해 평균 차이를 넣는다.

```
# 온습도계 24°C · 55%, 센서 23°C · 60% 였다면
TEMP_OFFSET=1
HUMIDITY_OFFSET=-5
```

고친 뒤 `sudo systemctl restart plant-observer`.

---

## 6. 네트워크가 끊기면

보내지 못한 것은 `pending/` 에 쌓인다.

- 온습도 → `pending/readings.jsonl` (한 줄에 하나)
- 사진 → `pending/photos/*.jpg` (파일 이름이 찍은 시각)

연결이 돌아오면 다음 차례에 쌓인 것부터 보낸다. 서버는 같은 기기의 같은 시각을
한 줄로 합치므로 두 번 보내도 기록이 중복되지 않는다.

- 인증 실패(401)도 쌓아둔다. 웹에서 새 코드를 받아 `.env` 를 고치면 그 식물로 들어간다
- 서버가 받지 않는 기록(400 — 형식 오류, 30일 넘은 기록)은 버린다. 버리지 않으면 뒤의 기록이 막힌다
- 30일 넘게 쌓인 것은 서버가 받지 않으므로 보내기 전에 정리한다

---

## 7. 안 될 때

| 증상 | 확인할 것 |
|---|---|
| `기기 인증 실패(401)` | `.env` 의 `PLANT_TOKEN`. 웹에서 새 코드를 발급했다면 예전 코드는 못 쓴다 |
| `센서 값이 모자랍니다` 가 반복 | 배선과 `SENSOR_PIN`. DHT11 은 원래 실패가 잦아 가끔은 정상이다 |
| 사진만 안 올라감 | `sudo raspi-config` 에서 카메라, `libcamera-hello` 로 카메라 자체 확인 |
| 기록 시각이 어긋남 | `timedatectl` — 시간대가 `Asia/Seoul` 인지 |
| 관찰일지에 `연결 끊김` | 기기 기록이 1시간 넘게 없을 때 뜬다. `systemctl status plant-observer` |
| 진단 결과에 `기기가 응답하지 않아 마지막 사진…` | 기기가 30초 넘게 서버에 오지 않았거나 60초 안에 사진을 못 올렸다. 로그에 `촬영 요청 확인 실패` 가 있는지 |

---

## 8. 서버가 하는 일

| 보내는 것 | 받는 곳 |
|---|---|
| 온습도 | `POST /api/device/readings` — `{ temperature, humidity, measuredAt }` 또는 `{ readings: [...] }` |
| 사진 | `POST /api/device/snapshots` — multipart `photo`, `capturedAt` |
| 촬영 요청 확인 | `GET /api/device/capture` — 10초마다. `{ capture: true }` 면 바로 찍어 위 사진 주소로 올린다 |

모두 `Authorization: Bearer <코드>` 를 붙인다.

### 지금 찍기 (진단 버튼)

서버는 파이에 직접 접속할 수 없어서 파이가 물어보는 방식이다.

1. 웹에서 진단 버튼을 누르면 서버가 그 기기 앞으로 촬영 요청을 남긴다
   (Storage 의 `plant-photos/capture-requests/<기기 id>` 빈 파일. DB 표는 쓰지 않는다)
2. 파이가 10초 안에 요청을 보고 한 장 찍어 올린다. 사진이 올라가면 서버가 요청을 지운다
3. 웹은 최대 60초 기다렸다가 그 사진으로 진단한다.
   기기가 꺼져 있거나 60초 안에 사진이 안 오면 마지막 사진으로 진단하고 결과에 그렇게 적는다

확인 주기는 `.env` 의 `CAPTURE_POLL_SEC` (5~10, 기본 10). 10초면 한 달 약 26만 번으로
Vercel 무료 한도(월 100만 번) 안이다. 요청 확인은 측정과 따로 돌아서 측정 중에도 늦지 않는다.
매일 오전 11시에 서버가 그날 10시 사진과 하루 평균 온습도로 관찰일지를 쓴다.
