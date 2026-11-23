// 식물 판별 정확도를 잰다. 정답을 아는 사진으로 /api/identify 를 불러 맞춘 비율을 낸다.
//
//   npm run eval                       eval/answers.csv 의 사진을 모두 판별
//   npm run eval -- --url https://…    배포한 서버로 (기본은 http://localhost:3000)
//
// 개발 서버(npm run dev)가 떠 있어야 한다. 사용자가 쓰는 것과 같은 API 를 부르므로
// 프롬프트와 모델을 그대로 평가한다. 로그인 없이 부르므로 판별 기록은 남지 않는다.
// 사진 한 장에 Gemini 를 한 번 부른다 (30장이면 1~2분).
//
// 준비와 채점 기준은 eval/README.md 를 볼 것.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

const EVAL_DIR = "eval";
const PHOTO_DIR = join(EVAL_DIR, "photos");
const ANSWERS = join(EVAL_DIR, "answers.csv");
const RESULT_DIR = join(EVAL_DIR, "results");

// Vercel 은 요청 본문을 4.5MB 까지만 받는다. 배포 서버로 보낼 때만 걸린다.
const DEPLOY_LIMIT = 4 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".heic": "image/heic",
};

type Answer = { file: string; koreanName: string; scientificName: string };

/**
 * 채점 결과.
 *   식물 사진     correct(종 일치) · genus(속만 일치) · abstain(판별 불가) · wrong
 *   식물 아닌 사진 rejected(판별 불가로 거절 — 맞은 것) · wrong
 */
type Grade = "correct" | "genus" | "wrong" | "abstain" | "rejected" | "error";

type Row = Answer & {
  gotKorean: string;
  gotScientific: string;
  grade: Grade;
  ms: number;
};

const GRADE_LABEL: Record<Grade, string> = {
  correct: "정답",
  genus: "속 일치",
  wrong: "오답",
  abstain: "판별 불가",
  rejected: "거절",
  error: "오류",
};

/** 학명 칸이 비어 있으면 식물이 아닌 사진이다 (eval/README.md) */
const isNonPlant = (a: Answer) => !a.scientificName.trim();

// ── 정답 파일 ───────────────────────────────────────────────────────
/** 한 줄을 칸으로 나눈다. 큰따옴표로 감싼 칸 안의 쉼표는 나누지 않는다. */
function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;

  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

async function readAnswers(): Promise<Answer[]> {
  let text: string;
  try {
    text = await readFile(ANSWERS, "utf-8");
  } catch {
    console.error(`${ANSWERS} 가 없습니다. eval/answers.example.csv 를 복사해 채우세요.`);
    process.exit(1);
  }

  // 엑셀이 붙이는 BOM 을 떼고, 첫 줄(머리글)은 건너뛴다
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).slice(1);

  return lines
    .filter((line) => line.trim() && !line.startsWith("#"))
    .map((line) => {
      const [file = "", koreanName = "", scientificName = ""] = splitCsv(line);
      return { file, koreanName, scientificName };
    })
    .filter((a) => a.file);
}

// ── 채점 ────────────────────────────────────────────────────────────
/**
 * 학명을 "속 종" 두 단어로 줄인다.
 * "Monstera deliciosa Liebm." → "monstera deliciosa"
 * "Epipremnum aureum 'Marble Queen'" → "epipremnum aureum" (품종은 사진으로 가리기 어렵다)
 */
function binomial(name: string): string {
  return name
    .toLowerCase()
    .replace(/['"‘’“”].*$/, "") // 품종 표기 이후
    .replace(/\b(var|subsp|ssp|f|cv)\..*$/, "") // 변종·아종 이후
    .replace(/[^a-z\s×]/g, " ")
    .split(/\s+/)
    .filter((w) => w && w !== "×" && w !== "x")
    .slice(0, 2)
    .join(" ");
}

const genus = (name: string) => binomial(name).split(" ")[0] ?? "";

/** 한글 이름은 띄어쓰기만 다른 경우가 많다 ("스투키 산세베리아" / "스투키산세베리아") */
const compact = (name: string) => name.replace(/\s+/g, "");

/** 정답 칸은 | 로 다른 이름을 여러 개 적을 수 있다 (학명이 바뀐 종, 유통명이 여럿인 종) */
const alternatives = (cell: string) => cell.split("|").map((s) => s.trim()).filter(Boolean);

function grade(answer: Answer, koreanName: string, scientificName: string, confident: boolean): Grade {
  if (isNonPlant(answer)) return confident ? "wrong" : "rejected";
  if (!confident) return "abstain";

  const wants = alternatives(answer.scientificName).map(binomial).filter(Boolean);
  const koreans = alternatives(answer.koreanName).map(compact);
  const got = binomial(scientificName);

  // 학명이 같거나, 한글 이름이 정확히 같으면 정답
  if (wants.includes(got) || koreans.includes(compact(koreanName))) return "correct";

  if (got && wants.some((want) => genus(want) === genus(got))) return "genus";
  return "wrong";
}

// ── 판별 ────────────────────────────────────────────────────────────
async function identify(base: string, answer: Answer): Promise<Row> {
  const path = join(PHOTO_DIR, answer.file);
  const blank = { gotKorean: "", gotScientific: "", ms: 0 };

  const mime = MIME[extname(answer.file).toLowerCase()];
  if (!mime) {
    return { ...answer, ...blank, gotKorean: "지원하지 않는 형식", grade: "error" };
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return { ...answer, ...blank, gotKorean: "사진 없음", grade: "error" };
  }

  if (!base.includes("localhost") && bytes.length > DEPLOY_LIMIT) {
    return { ...answer, ...blank, gotKorean: "4MB 초과 (배포 서버 한도)", grade: "error" };
  }

  const form = new FormData();
  form.append("photo", new Blob([new Uint8Array(bytes)], { type: mime }), answer.file);

  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/identify`, { method: "POST", body: form });
    const ms = Date.now() - started;
    const data = await res.json();

    if (!res.ok) {
      return { ...answer, ...blank, ms, gotKorean: data.error ?? `HTTP ${res.status}`, grade: "error" };
    }

    return {
      ...answer,
      gotKorean: data.koreanName ?? "",
      gotScientific: data.scientificName ?? "",
      ms,
      grade: grade(answer, data.koreanName ?? "", data.scientificName ?? "", data.confident === true),
    };
  } catch {
    console.error(`\n${base} 에 연결하지 못했습니다. npm run dev 가 떠 있는지 확인하세요.`);
    process.exit(1);
  }
}

// ── 결과 ────────────────────────────────────────────────────────────
const pct = (n: number, total: number) => (total ? `${((n / total) * 100).toFixed(1)}%` : "-");

function csvCell(value: string | number): string {
  const s = String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function saveResult(rows: Row[], base: string): Promise<string> {
  await mkdir(RESULT_DIR, { recursive: true });

  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const path = join(RESULT_DIR, `identify-${stamp}.csv`);

  const header = "file,answer_korean,answer_scientific,got_korean,got_scientific,grade,ms";
  const lines = rows.map((r) =>
    [r.file, r.koreanName, r.scientificName, r.gotKorean, r.gotScientific, r.grade, r.ms]
      .map(csvCell)
      .join(",")
  );

  // 엑셀에서 한글이 깨지지 않게 BOM 을 붙인다
  await writeFile(path, "﻿" + [`# server ${base}`, header, ...lines].join("\n") + "\n", "utf-8");
  return path;
}

async function main() {
  const args = process.argv.slice(2);
  const base = (
    args.includes("--url") ? args[args.indexOf("--url") + 1] : process.env.EVAL_URL ?? "http://localhost:3000"
  ).replace(/\/$/, "");

  try {
    await stat(PHOTO_DIR);
  } catch {
    console.error(`${PHOTO_DIR} 폴더가 없습니다.`);
    process.exit(1);
  }

  const answers = await readAnswers();
  if (answers.length === 0) {
    console.error(`${ANSWERS} 에 사진이 없습니다.`);
    process.exit(1);
  }

  console.log(`${answers.length}장 판별 · 서버 ${base}\n`);

  const rows: Row[] = [];
  for (const [i, answer] of answers.entries()) {
    // 한 장씩 차례로. 한꺼번에 보내면 Gemini 요청 한도에 걸린다.
    const row = await identify(base, answer);
    rows.push(row);

    const no = String(i + 1).padStart(2, " ");
    const got = row.grade === "error" ? row.gotKorean : `${row.gotKorean} (${row.gotScientific})`;
    console.log(`${no}. ${GRADE_LABEL[row.grade].padEnd(5, "　")} ${answer.file} — 정답 ${answer.koreanName} · 판별 ${got}`);
  }

  // 오류(사진 없음, 서버 오류)는 판별을 못 한 것이라 분모에서 뺀다
  const done = rows.filter((r) => r.grade !== "error");
  const plants = done.filter((r) => !isNonPlant(r));
  const others = done.filter(isNonPlant);
  const count = (list: Row[], g: Grade) => list.filter((r) => r.grade === g).length;

  const correct = count(plants, "correct");
  const genusOnly = count(plants, "genus");
  const times = done.map((r) => r.ms);
  const avgMs = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : 0;
  const errors = rows.length - done.length;

  console.log(`
── 결과 ─────────────────────────────
식물 사진     ${plants.length}장${errors ? ` (오류 ${errors}장 제외)` : ""}
  종 정확도   ${correct}/${plants.length} = ${pct(correct, plants.length)}
  속까지 일치 ${correct + genusOnly}/${plants.length} = ${pct(correct + genusOnly, plants.length)}
  판별 불가   ${count(plants, "abstain")}장 — 모르면 모른다고 답한 경우
  오답        ${count(plants, "wrong")}장`);

  if (others.length) {
    const rejected = count(others, "rejected");
    console.log(`식물 아닌 사진 ${others.length}장
  거절률      ${rejected}/${others.length} = ${pct(rejected, others.length)}`);
  }

  console.log(`평균 응답     ${(avgMs / 1000).toFixed(1)}초`);

  const path = await saveResult(rows, base);
  console.log(`\n장별 결과: ${path}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
