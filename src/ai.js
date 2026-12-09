// Gemini 호출 — 회의록 초안 작성, 녹음 전사, 전사문으로 회의록 작성 (Firebase AI Logic·Gemini Developer API)
// 사용 전 Firebase 콘솔 → AI Logic 에서 "Gemini Developer API" 사용 설정이 필요합니다.
import { getAI, getGenerativeModel, GoogleAIBackend } from 'firebase/ai';
import { app } from './firebase.js';

// 앞에서부터 차례로 시도 (프로젝트에서 쓸 수 없는 모델이면 다음 것으로)
const MODELS = ['gemini-3.6-flash', 'gemini-2.5-flash'];
let ai = null;

const missingModel = (e) => /not found|404|not supported|is not available/i.test(String(e?.message || e));

/** 회의 정보와 논의 요지로 <안건 및 회의결과> 지시문 만들기 — 참석자 이름은 보내지 않고 부서명만 보냄 */
export function minutesPrompt({ topic, depts, gist }) {
  const one = depts.length < 2;
  return [
    '대학혁신지원사업 회의비 지출결의서에 첨부하는 회의록의 <안건 및 회의결과> 본문을 작성하십시오.',
    '',
    '[회의 정보]',
    `주제: ${topic}`,
    `참석 부서: ${depts.join(', ') || '(미기재)'}`,
    '',
    '[실제 논의 요지 - 작성 근거는 이것뿐임]',
    gist,
    '',
    '[작성 규칙]',
    '1. 구성은 아래 3개 대목으로 고정하고 대목 사이에 빈 줄 1줄을 둠.',
    "   '1. 주요 논의 내용' : ' * 소주제' 2~3개, 소주제마다 '   - 세부 내용' 2~3줄",
    `   '2. 부서별 역할 분담' : ' * 부서명: 역할' 형식으로 참석 부서마다 1줄, 필요하면 ' * 공통: ' 1줄${one ? " (참석 부서가 하나이면 제목을 '2. 담당별 역할 분담'으로 함)" : ''}`,
    "   '3. 향후 일정 및 후속 조치' : ' * 항목: 내용' 2~3줄",
    '2. 분량은 빈 줄을 뺀 18~22줄, 한 줄은 45자 이내.',
    '3. 문체는 개조식 명사형 종결(점검, 정비, 마련, 공유 예정 등)이며 마침표를 쓰지 않음.',
    '4. 논의 요지에 적힌 내용만 풀어 씀. 요지를 현황, 쟁점, 개선 방향으로 구체화하는 것은 되지만 요지에 없는 수치, 날짜, 금액, 인명, 기관명, 확정된 결정사항은 쓰지 않음.',
    "5. 역할 분담이나 후속 조치가 요지에 없으면 요지에서 자연히 도출되는 범위로만 쓰고 그 줄 끝에 ' [확인 필요]'를 붙임.",
    "6. 들여쓰기는 예시와 같이 ' * '는 공백 1칸, '   - '는 공백 3칸으로 시작함.",
    '7. 본문만 출력함. 머리말, 설명, 굵은 글씨 표시(**), 코드블록 표시는 쓰지 않음.',
    '',
    '[형식 예시]',
    '1. 주요 논의 내용',
    ' * 성과관리 및 지표 정비',
    '   - 부서별로 분산된 운영 실적의 관리 기준 일원화',
    '   - 지표 보완: 참여 인원 외 만족도, 학습성과 등 다각적 평가 지표 도입',
    '',
    '2. 부서별 역할 분담',
    ' * 성과관리팀: 성과자료 제출 기준 및 표준 양식 마련',
    '',
    '3. 향후 일정 및 후속 조치',
    ' * 회의 결과 공유: 과제별 담당 부서, 일정, 제출 항목 정리 후 관련 부서 배포',
  ].join('\n');
}

const clean = (t) => t.replace(/^```[a-z]*\n?/i, '').replace(/```\s*$/, '').replace(/\*\*/g, '').replace(/\s+$/, '');

/** 모델을 차례로 시도하며 생성 — 쓸 수 없는 모델이면 다음 것으로 */
async function generate(contents, generationConfig) {
  ai ||= getAI(app, { backend: new GoogleAIBackend() });
  let last = null;
  for (const name of MODELS) {
    try {
      const model = getGenerativeModel(ai, { model: name, generationConfig });
      const res = await model.generateContent(contents);
      const text = res.response.text();
      if (!text?.trim()) throw new Error('빈 응답');
      return text;
    } catch (e) {
      last = e;
      if (!missingModel(e)) break;
    }
  }
  throw last;
}

/** @returns {Promise<string>} 본문 초안 */
export async function draftMinutes(info) {
  return clean(await generate(minutesPrompt(info), { temperature: 0.4 }));
}

/* ───────── 녹음 → 전사 → 회의록 ───────── */
const mmss = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
export const hhmmss = (sec) => (sec >= 3600 ? `${Math.floor(sec / 3600)}:${mmss(sec % 3600)}` : mmss(sec));

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1] || '');
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

/** 구간 안 시각 [mm:ss] → 회의 시작 기준 시각으로 */
export function shiftTimes(text, offsetSec) {
  return text.replace(/^\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/gm, (m, a, b, c) => {
    const sec = c != null ? +a * 3600 + +b * 60 + +c : +a * 60 + +b;
    return `[${hhmmss(sec + offsetSec)}]`;
  });
}

/**
 * 녹음 한 조각 받아 적기
 * @param {{wav:Blob, index:number, total:number, offsetSec:number, lenSec:number, prevTail:string, people:string}} o
 * @returns {Promise<string>} 회의 시작 기준 시각이 붙은 전사문
 */
export async function transcribeChunk(o) {
  const data = await blobToBase64(o.wav);
  const prompt = [
    `회의 녹음의 일부입니다 (전체 ${o.total}개 구간 중 ${o.index + 1}번째, 길이 약 ${Math.round(o.lenSec / 60)}분).`,
    '들리는 한국어 발언을 그대로 받아 적으십시오.',
    '',
    '[규칙]',
    '1. 요약, 해석, 윤문을 하지 않음. "음", "어" 같은 군말만 빼고 말한 그대로 적음.',
    '2. 말하는 사람이 바뀔 때마다 줄을 바꾸고, 줄 앞에 이 구간 시작 기준 시각과 화자를 "[mm:ss] 화자1: " 형식으로 붙임.',
    '3. 화자 번호는 앞 구간과 같은 사람이면 같은 번호를 씀(아래 앞 구간 끝부분 참고). 이름은 녹음에서 호명이나 자기소개로 분명할 때만 "화자1(김OO)"처럼 덧붙임.',
    '4. 잘 들리지 않는 말은 [불명확], 30초 이상 말이 없으면 [무음]으로 적음.',
    '5. 숫자, 날짜, 금액, 기관명은 들린 그대로 적고, 추정하여 고치지 않음.',
    '6. 전사문만 출력하고 머리말, 설명, 코드블록 표시는 쓰지 않음.',
    o.people ? `\n[참석자 참고 - 이름 표기에만 씀]\n${o.people}` : '',
    o.prevTail ? `\n[앞 구간 끝부분 - 화자 번호 맞추기용, 다시 적지 말 것]\n${o.prevTail}` : '',
  ].filter((x) => x !== '').join('\n');
  const text = await generate(
    [{ text: prompt }, { inlineData: { mimeType: 'audio/wav', data } }],
    { temperature: 0.1, maxOutputTokens: 16384 },
  );
  return shiftTimes(clean(text), o.offsetSec);
}

/** 전사문으로 회의록 쓰기 지시문 */
function meetingPrompt({ transcript, title, date, people }) {
  return [
    '아래는 회의 녹음을 자동으로 받아 적은 전사문입니다(오인식이 있을 수 있음). 이를 근거로 회의록을 작성하십시오.',
    '',
    '[회의 정보]',
    `회의명: ${title || '(미입력 - 내용에서 정할 것)'}`,
    `회의 일자: ${date || '(미입력)'}`,
    `참석자: ${people || '(미입력)'}`,
    '',
    '[작성 규칙]',
    '1. 전사문에 있는 내용만 씀. 전사문에 없는 수치, 날짜, 금액, 인명, 기관명, 결정은 만들지 않음.',
    '2. 모든 문장은 개조식 명사형 종결(~함, ~임, ~예정, ~필요 등)로 쓰고 마침표를 쓰지 않음.',
    '3. 결정사항(decisions)에는 회의에서 분명히 합의되거나 확정된 것만 넣음. 그렇지 않으면 논의 내용이나 미결 사항으로 넣음.',
    '4. 후속 조치(actions)의 담당(owner)과 기한(due)은 전사문에 나온 경우에만 적고, 없으면 빈 문자열로 둠.',
    '5. 오인식으로 의심되는 고유명사나 숫자, 근거가 약한 항목은 그 문장 끝에 " [확인 필요]"를 붙임.',
    '6. 안건(agenda)은 실제 논의 흐름대로 2~6개로 묶고, 안건마다 논의 내용(points) 2~6개, 각 60자 이내.',
    '7. gist는 지출결의서용 회의록 초안에 쓸 핵심 논의 요지 3~5개, 각 40자 이내.',
    '8. 아래 JSON 형식으로만 출력함.',
    '{"title":"회의명(입력이 있으면 그대로, 없으면 20자 이내로 정함)","overview":["회의 목적·성격 1~2개"],"agenda":[{"topic":"안건","points":["논의 내용"]}],"decisions":["결정사항"],"actions":[{"task":"할 일","owner":"담당","due":"기한"}],"pending":["미결·추가 검토 사항"],"gist":["핵심 요지"]}',
    '',
    '[전사문]',
    transcript,
  ].join('\n');
}

const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);
/** 모델 응답(JSON)을 정해진 모양으로 정리 */
export function normalizeMinutes(raw) {
  const t = String(raw).replace(/^```[a-z]*\n?/i, '').replace(/```\s*$/, '').trim();
  const j = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  return {
    title: String(j.title || '').trim(),
    overview: arr(j.overview),
    agenda: (Array.isArray(j.agenda) ? j.agenda : []).map((a) => ({ topic: String(a?.topic || '').trim(), points: arr(a?.points) })).filter((a) => a.topic || a.points.length),
    decisions: arr(j.decisions),
    actions: (Array.isArray(j.actions) ? j.actions : []).map((a) => ({ task: String(a?.task || '').trim(), owner: String(a?.owner || '').trim(), due: String(a?.due || '').trim() })).filter((a) => a.task),
    pending: arr(j.pending),
    gist: arr(j.gist),
  };
}

/** 전사문 → 회의록(구조) */
export async function writeMeetingMinutes(info) {
  const raw = await generate(meetingPrompt(info), { temperature: 0.3, maxOutputTokens: 8192, responseMimeType: 'application/json' });
  return normalizeMinutes(raw);
}
