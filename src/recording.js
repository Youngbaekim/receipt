// 녹음으로 회의록 만들기 — 워치·휴대폰 녹음 파일을 6분씩 나눠 받아 적고(Gemini) 회의록으로 정리
// 받아 적은 조각은 하나씩 Firestore(users/{uid}/meetings)에 남겨, 중간에 끊겨도 같은 파일로 이어서 처리
import * as store from './store.js';
import { canPickDir, canPickFile, getDir, allowDir, saveToDir, askFile, writeFile } from './savedir.js';
import { kdate } from './minutes.js';
import { CHUNK_SEC, RATE, probeDuration, decodeToPcm, chunkRanges, wavBlob } from './audio.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** [확인 필요] 강조 */
const hl = (s) => esc(s).replace(/\[확인 필요\]/g, '<mark>[확인 필요]</mark>');
const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dur = (sec) => {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}시간 ${m}분` : m ? `${m}분 ${s}초` : `${s}초`;
};
const mb = (n) => `${(n / 1048576).toFixed(1)}MB`;
const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ACCEPT = 'audio/*,.m4a,.mp3,.wav,.aac,.ogg,.amr,.3gp,.webm,.flac';

/* ───────── 화면 꺼짐 막기 (처리 중) ───────── */
let lock = null;
let wantLock = false;
async function grabLock() {
  if (!wantLock || !('wakeLock' in navigator) || document.hidden) return;
  try { lock = await navigator.wakeLock.request('screen'); } catch { /* 무시 */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) grabLock(); });
const keepAwake = (on) => { wantLock = on; if (on) grabLock(); else { lock?.release().catch(() => {}); lock = null; } };

/* ───────── 내보내기 ───────── */
function minutesBodyHtml(m, meta) {
  const li = (a) => (a.length ? `<ul>${a.map((x) => `<li>${hl(x)}</li>`).join('')}</ul>` : '<p class="none">해당 없음</p>');
  const agenda = m.agenda.length
    ? m.agenda.map((a, i) => `<h4>${i + 1}) ${hl(a.topic)}</h4>${li(a.points)}`).join('')
    : '<p class="none">해당 없음</p>';
  const actions = m.actions.length
    ? `<table class="act"><colgroup><col style="width:58%"><col style="width:22%"><col style="width:20%"></colgroup><thead><tr><th>할 일</th><th>담당</th><th>기한</th></tr></thead><tbody>${m.actions.map((a) => `<tr><td>${hl(a.task)}</td><td>${hl(a.owner) || '-'}</td><td>${hl(a.due) || '-'}</td></tr>`).join('')}</tbody></table>`
    : '<p class="none">해당 없음</p>';
  return `
  <table class="meta"><colgroup><col style="width:18%"><col></colgroup><tbody>
    <tr><th>회의명</th><td>${esc(meta.title || m.title)}</td></tr>
    <tr><th>일시</th><td>${esc(kdate(meta.date) || meta.date || '-')}${meta.durationSec ? ` (녹음 ${esc(dur(meta.durationSec))})` : ''}</td></tr>
    <tr><th>참석자</th><td>${esc(meta.people || '-')}</td></tr>
  </tbody></table>
  <h3>■ 회의 개요</h3>${li(m.overview)}
  <h3>■ 주요 논의 내용</h3>${agenda}
  <h3>■ 결정사항</h3>${li(m.decisions)}
  <h3>■ 후속 조치</h3>${actions}
  <h3>■ 미결·추가 검토 사항</h3>${li(m.pending)}`;
}

/** A4 세로 인쇄용 회의록(HTML 한 파일) — 1쪽부터 회의록, 다음 쪽부터 붙임(전사문) */
function a4Html(m, meta, transcript) {
  const title = meta.title || m.title || '회의록';
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>회의록 - ${esc(title)}</title>
<style>
@page { size: A4 portrait; margin: 18mm 17mm 18mm; @bottom-center { content: counter(page) " / " counter(pages); font: 9pt 'Malgun Gothic', sans-serif; color: #777; } }
* { box-sizing: border-box; }
body { margin: 0; background: #e9ebee; color: #1b1f24; font-family: 'Malgun Gothic', 'Apple SD Gothic Neo', sans-serif; font-size: 10.5pt; line-height: 1.6; word-break: keep-all; overflow-wrap: anywhere; }
.page { width: 210mm; min-height: 297mm; margin: 10mm auto; padding: 18mm 17mm; background: #fff; box-shadow: 0 2px 10px rgba(0,0,0,.12); }
h1 { margin: 0 0 4mm; font-size: 18pt; letter-spacing: .5em; text-align: center; color: #243e6b; }
h2 { margin: 0 0 4mm; font-size: 13pt; color: #243e6b; border-bottom: 2px solid #243e6b; padding-bottom: 1.5mm; }
h3 { margin: 5mm 0 1.5mm; font-size: 11.5pt; color: #243e6b; }
h4 { margin: 2.5mm 0 1mm; font-size: 10.5pt; }
ul { margin: 0; padding-left: 5mm; } li { margin: .6mm 0; }
.none { margin: 0; color: #888; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
th, td { border: 1px solid #b9c0c9; padding: 1.6mm 2.2mm; vertical-align: top; }
th { background: #eef2f8; font-weight: 700; text-align: center; white-space: nowrap; }
.meta { margin-bottom: 3mm; } .meta th { width: 18%; }
.act td:nth-child(2), .act td:nth-child(3) { text-align: center; }
mark { background: #fff1b8; color: inherit; padding: 0 1px; }
.note { margin-top: 6mm; font-size: 8.5pt; color: #777; }
.tr { white-space: pre-wrap; font-size: 9pt; line-height: 1.55; font-family: inherit; margin: 0; }
@media print { body { background: #fff; } .page { margin: 0; padding: 0; width: auto; min-height: 0; box-shadow: none; } .page + .page { break-before: page; } h3, h4 { break-after: avoid; } tr { break-inside: avoid; } }
</style></head><body>
<section class="page"><h1>회 의 록</h1>${minutesBodyHtml(m, meta)}
<p class="note">※ 녹음을 자동으로 받아 적어 정리한 회의록임. [확인 필요] 표시 항목과 수치·고유명사는 원 녹음과 대조 필요</p></section>
<section class="page"><h2>붙임. 전사문</h2><pre class="tr">${esc(transcript)}</pre></section>
</body></html>`;
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/** 회의록 폴더를 지정해 두었으면 그 폴더에, 아니면 위치를 묻거나 내려받기 — 단추를 누른 직후에 불러야 함 */
async function saveFile(name, blob, type) {
  const dir = canPickDir() ? await getDir() : null;
  if (dir) {
    if (!(await allowDir(dir))) throw new Error(`'${dir.name}' 폴더에 쓰는 것이 허용되지 않았습니다.`);
    return `'${dir.name}' 폴더에 저장했습니다: ${await saveToDir(dir, name, blob)}`;
  }
  if (canPickFile()) return `저장했습니다: ${await writeFile(await askFile(name, type), blob)}`;
  download(blob, name);
  return `저장했습니다: ${name}`;
}

/* ───────── 화면 ───────── */
/**
 * @param {{file?:File, toMinutes:(p:{topic:string, gist:string, date:string})=>void}} opt
 */
export function openRecording({ file: firstFile, toMinutes } = {}) {
  $('#rec')?.remove();
  const root = document.createElement('div');
  root.id = 'rec';
  root.className = 'mn';
  root.innerHTML = `
  <div class="mn-in">
    <header class="mn-head"><h1>🎙 녹음으로 회의록 만들기</h1><button class="icon-btn" id="rc-x" aria-label="닫기">✕</button></header>

    <details class="mn-sec rc-saved" id="rc-saved" hidden><summary><h2>저장된 회의록 <span class="mn-meta" id="rc-nsaved"></span></h2></summary><ul class="rc-list" id="rc-list"></ul></details>

    <section class="mn-sec">
      <h2>① 녹음 파일</h2>
      <button class="btn-primary rc-pick" id="rc-pick">🎙 녹음 파일 고르기</button>
      <div class="rc-file" id="rc-file" hidden></div>
      <p class="mn-meta">갤럭시 워치 녹음은 휴대폰 <b>음성 녹음</b> 앱에 자동으로 옮겨집니다 (내장 메모리 › Recordings › Sounds › Watch).
        휴대폰에 이 앱을 설치해 두면 음성 녹음 앱에서 파일을 <b>공유 → YB영수증</b>으로 바로 보낼 수 있습니다.</p>
    </section>

    <section class="mn-sec">
      <h2>② 회의 정보 <span class="mn-meta">비워 두면 내용에서 정합니다</span></h2>
      <div class="mn-row">
        <label class="field"><span>회의명</span><input id="rc-title" placeholder="예) 교육혁신 성과과제 점검회의" /></label>
        <label class="field"><span>회의 일자</span><input type="date" id="rc-date" /></label>
      </div>
      <label class="field"><span>참석자 (화자 이름 표기에만 참고)</span><input id="rc-people" placeholder="예) 김영배 팀장, 이OO 선생님, 박OO 주무관" /></label>
      <div class="mn-gen"><button class="btn-primary rc-go" id="rc-go" disabled>회의록 만들기</button><span class="mn-meta" id="rc-est"></span></div>
    </section>

    <section class="mn-sec" id="rc-prog" hidden>
      <h2>진행 <button class="btn-ghost" id="rc-stop">중지</button></h2>
      <ol class="rc-steps" id="rc-steps"></ol>
      <div class="bar rc-bar"><i id="rc-bar"></i></div>
      <p class="mn-meta" id="rc-pmsg"></p>
    </section>

    <section class="mn-sec" id="rc-out" hidden>
      <h2>③ 회의록 <span class="mn-meta" id="rc-chk"></span></h2>
      <article class="rc-doc" id="rc-doc"></article>
      <details class="rc-tr"><summary>전사문 보기</summary><pre id="rc-tr"></pre></details>
      <div class="rc-btns">
        <button class="btn-primary" id="rc-a4">📄 A4 회의록 저장 (HTML)</button>
        <button class="btn-ghost" id="rc-txt">전사문 저장 (.txt)</button>
        <button class="btn-ghost" id="rc-tomin">→ 지출결의 회의록으로</button>
        <button class="btn-ghost" id="rc-redo">↻ 회의록 다시 쓰기</button>
      </div>
    </section>

    <footer class="mn-foot"><p class="mn-msg" id="rc-msg" role="status"></p><button class="btn-ghost" id="rc-close">닫기</button></footer>
    <input type="file" id="rc-input" accept="${ACCEPT}" hidden />
  </div>`;
  document.body.appendChild(root);
  const q = (s) => $(s, root);

  let file = null;          // 고른 녹음 파일
  let fileSec = 0;
  let saved = [];           // 저장된 회의록
  let cur = null;           // 지금 보고 있는/만드는 회의록 기록
  let running = false;
  let stopAsked = false;
  let storeWarned = false;

  const msg = (t, err) => { q('#rc-msg').textContent = t; q('#rc-msg').classList.toggle('err', !!err); };
  const persist = (m) => store.saveMeeting(m).catch((e) => {
    console.error('[YB-Receipt] 회의록 기록 저장', e);
    if (!storeWarned) {
      storeWarned = true;
      msg(e.code === 'permission-denied'
        ? '진행 기록을 서버에 남기지 못했습니다(Firestore 규칙에 meetings 허용 필요). 결과는 이 화면에서 파일로 저장해 주세요.'
        : `진행 기록을 서버에 남기지 못했습니다: ${e.code || e.message}`, true);
    }
  });

  /* 저장된 회의록 목록 */
  const stateOf = (m) => (m.status === 'done' ? '' : ` · <span class="warn">받아 적기 ${(m.segments || []).length}/${m.total || '?'}에서 멈춤</span>`);
  function renderSaved() {
    q('#rc-saved').hidden = !saved.length;
    q('#rc-nsaved').textContent = `${saved.length}건`;
    q('#rc-list').innerHTML = saved.map((m) => `<li data-id="${esc(m.id)}"><button class="rc-open"><b>${esc(m.title || m.minutes?.title || m.fileName || '제목 없음')}</b>
      <small>${esc((m.date || '').replace(/-/g, '.'))}${m.durationSec ? ` · ${esc(dur(m.durationSec))}` : ''}${stateOf(m)}</small></button>
      <button class="icon-btn rc-del" title="이 회의록 기록 삭제" aria-label="삭제">🗑</button></li>`).join('');
  }
  store.listMeetings().then((l) => { saved = l; renderSaved(); markResume(); }).catch((e) => console.warn('[YB-Receipt] 회의록 목록', e));

  q('#rc-list').onclick = async (e) => {
    const li = e.target.closest('li');
    if (!li || running) return;
    const m = saved.find((x) => x.id === li.dataset.id);
    if (!m) return;
    if (e.target.closest('.rc-del')) {
      if (!confirm(`'${m.title || m.fileName}' 회의록 기록을 삭제할까요? (녹음 파일은 지워지지 않음)`)) return;
      await store.removeMeeting(m.id).catch((er) => msg(`삭제하지 못했습니다: ${er.code || er.message}`, true));
      saved = saved.filter((x) => x.id !== m.id);
      if (cur?.id === m.id) { cur = null; q('#rc-out').hidden = true; }
      renderSaved();
      return;
    }
    cur = { ...m };
    q('#rc-title').value = m.title || '';
    q('#rc-date').value = m.date || '';
    q('#rc-people').value = m.people || '';
    if (m.status === 'done' && m.minutes) { showResult(); msg(''); } else {
      q('#rc-out').hidden = true;
      msg(`이 회의는 받아 적기가 ${(m.segments || []).length}/${m.total}에서 멈췄습니다. 같은 녹음 파일(${m.fileName})을 고르면 이어서 처리합니다.`);
    }
    q('#rc-saved').open = false;
  };

  /* 녹음 파일 고르기 */
  const keyOf = (f) => `${f.name}|${f.size}`;
  function markResume() {
    if (!file) return;
    const r = saved.find((m) => m.fileKey === keyOf(file) && m.status !== 'done' && (m.segments || []).length);
    q('#rc-go').textContent = r ? `이어서 만들기 (${r.segments.length}/${r.total} 완료)` : '회의록 만들기';
  }
  async function setFile(f) {
    if (!f) return;
    if (!/^audio\//.test(f.type) && !/\.(m4a|mp3|wav|aac|ogg|amr|3gp|webm|flac|mp4)$/i.test(f.name)) return msg('녹음(오디오) 파일이 아닙니다.', true);
    file = f;
    fileSec = await probeDuration(f);
    const n = Math.max(1, Math.ceil((fileSec || 1) / CHUNK_SEC));
    q('#rc-file').hidden = false;
    q('#rc-file').innerHTML = `<b>${esc(f.name)}</b><br>${fileSec ? `길이 ${esc(dur(fileSec))} · ` : ''}${mb(f.size)} · ${esc(ymd(f.lastModified).replace(/-/g, '.'))} 녹음`;
    if (!q('#rc-date').value || !cur) q('#rc-date').value = ymd(f.lastModified || Date.now());
    q('#rc-est').textContent = fileSec ? `6분씩 ${n}조각으로 나눠 받아 적음 · 약 ${Math.max(1, Math.round(n * 0.6))}~${n * 2}분 예상` : '';
    q('#rc-go').disabled = false;
    cur = null;
    q('#rc-out').hidden = true;
    markResume();
    msg('');
  }
  q('#rc-pick').onclick = () => q('#rc-input').click();
  q('#rc-input').onchange = (e) => { setFile(e.target.files[0]); e.target.value = ''; };

  /* 진행 표시 */
  const STEPS = ['녹음 풀기 (기기 안에서)', '받아 적기 (Gemini)', '회의록 정리 (Gemini)'];
  function step(i, detail, p) {
    q('#rc-steps').innerHTML = STEPS.map((s, k) => `<li class="${k < i ? 'done' : k === i ? 'now' : ''}">${k < i ? '✓' : k === i ? '●' : '○'} ${s}${k === i && detail ? ` <small>${esc(detail)}</small>` : ''}</li>`).join('');
    q('#rc-bar').style.width = `${Math.round((p ?? 0) * 100)}%`;
  }
  const busy = (on) => {
    running = on;
    keepAwake(on);
    q('#rc-prog').hidden = !on;
    q('#rc-go').disabled = on || !file;
    q('#rc-pick').disabled = on;
    q('#rc-redo').disabled = on;
  };

  /** 다시 시도 — 사용량 초과(429)는 30초, 그 밖에는 3초 쉬고 최대 3번 */
  async function retry(fn, what) {
    for (let t = 1; ; t++) {
      if (stopAsked) throw new Error('중지');
      try { return await fn(); } catch (e) {
        const m = String(e?.message || e);
        if (t >= 3 || /App Check|API key|permission|not enabled|billing/i.test(m)) throw e;
        const wait = /429|quota|exhaust|rate/i.test(m) ? 30000 : 3000;
        q('#rc-pmsg').textContent = `${what} 다시 시도 중… (${t}/2, ${wait / 1000}초 뒤)`;
        await sleep(wait);
      }
    }
  }

  async function run() {
    if (!file || running) return;
    stopAsked = false;
    busy(true);
    msg('처리하는 동안 이 화면을 켜 두세요. 다른 앱으로 넘어가면 멈출 수 있습니다.');
    const t0 = Date.now();
    try {
      const ai = await import('./ai.js');
      step(0, '', 0);
      const pcm = await decodeToPcm(file, (p) => step(0, `${Math.round(p * 100)}%`, p * 0.1));
      const ranges = chunkRanges(pcm.length);
      const durationSec = pcm.length / RATE;
      const resume = saved.find((m) => m.fileKey === keyOf(file) && m.status !== 'done' && m.total === ranges.length);
      cur = {
        id: resume?.id || store.newId(), fileKey: keyOf(file), fileName: file.name, size: file.size, durationSec,
        title: q('#rc-title').value.trim(), date: q('#rc-date').value, people: q('#rc-people').value.trim(),
        createdAt: resume?.createdAt || Date.now(), status: 'transcribing', total: ranges.length, segments: [...(resume?.segments || [])],
      };
      persist(cur);
      if (!resume) { saved.unshift(cur); renderSaved(); }

      for (let i = cur.segments.length; i < ranges.length; i++) {
        const [s, e] = ranges[i];
        step(1, `${i + 1}/${ranges.length} 조각`, 0.1 + 0.75 * (i / ranges.length));
        q('#rc-pmsg').textContent = `경과 ${dur((Date.now() - t0) / 1000)}`;
        const prevTail = i ? cur.segments[i - 1].split('\n').filter(Boolean).slice(-10).join('\n') : '';
        cur.segments[i] = await retry(() => ai.transcribeChunk({
          wav: wavBlob(pcm, s, e), index: i, total: ranges.length, offsetSec: s / RATE, lenSec: (e - s) / RATE, prevTail, people: cur.people,
        }), `${i + 1}번째 조각`);
        persist({ id: cur.id, segments: cur.segments });
        renderSaved();
      }
      await writeMinutes(ai, t0);
    } catch (e) {
      console.error(e);
      const m = String(e?.message || e);
      if (m === '중지') msg(`중지했습니다. ${cur ? `받아 적은 ${cur.segments.length}/${cur.total}조각은 남아 있어 같은 파일로 이어서 할 수 있습니다.` : ''}`);
      else msg(/App Check/i.test(m) ? '처리하지 못했습니다. Firebase App Check 설정을 확인해 주세요.'
        : /decode|형식|풀 수 없/i.test(m) ? `녹음 파일을 풀지 못했습니다. 다른 형식(m4a·mp3·wav)으로 시도해 주세요. (${m.slice(-120)})`
          : `처리하지 못했습니다: ${m.slice(-200)}${cur ? ' — 다시 누르면 멈춘 곳부터 이어서 합니다.' : ''}`, true);
    } finally {
      busy(false);
      markResume();
    }
  }

  async function writeMinutes(ai, t0 = Date.now()) {
    step(2, '', 0.9);
    q('#rc-pmsg').textContent = `경과 ${dur((Date.now() - t0) / 1000)}`;
    const transcript = cur.segments.join('\n');
    cur.title = q('#rc-title').value.trim() || cur.title;
    cur.date = q('#rc-date').value || cur.date;
    cur.people = q('#rc-people').value.trim();
    const minutes = await retry(() => ai.writeMeetingMinutes({ transcript, title: cur.title, date: kdate(cur.date), people: cur.people }), '회의록 정리');
    cur.minutes = minutes;
    if (!cur.title) { cur.title = minutes.title; q('#rc-title').value = minutes.title; }
    cur.status = 'done';
    persist(cur);
    const i = saved.findIndex((m) => m.id === cur.id);
    if (i >= 0) saved[i] = { ...cur }; else saved.unshift({ ...cur });
    renderSaved();
    step(3, '', 1);
    showResult();
    msg(`회의록이 나왔습니다 (${dur((Date.now() - t0) / 1000)} 걸림). [확인 필요] 표시를 원 녹음과 대조해 주세요.`);
  }

  function showResult() {
    const m = cur.minutes;
    const meta = { title: cur.title || m.title, date: cur.date, people: cur.people, durationSec: cur.durationSec };
    q('#rc-doc').innerHTML = minutesBodyHtml(m, meta);
    q('#rc-tr').textContent = (cur.segments || []).join('\n');
    const c = JSON.stringify(m).match(/\[확인 필요\]/g)?.length || 0;
    q('#rc-chk').innerHTML = c ? `<span class="bad">확인 필요 ${c}건</span>` : '확인 필요 0건';
    q('#rc-out').hidden = false;
    q('#rc-out').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const nameOf = (kind, ext) => `YB_C_${kind}_${(cur.date || ymd(Date.now())).replace(/-/g, '.')}_${safe(cur.title || cur.minutes?.title || '회의')}.${ext}`;
  q('#rc-a4').onclick = async () => {
    if (!cur?.minutes) return;
    const meta = { title: q('#rc-title').value.trim() || cur.title, date: q('#rc-date').value || cur.date, people: q('#rc-people').value.trim() || cur.people, durationSec: cur.durationSec };
    const blob = new Blob([a4Html(cur.minutes, meta, (cur.segments || []).join('\n'))], { type: 'text/html' });
    try { msg(await saveFile(nameOf('회의록', 'html'), blob, { description: 'HTML 문서', accept: { 'text/html': ['.html'] } })); } catch (e) {
      if (e.name !== 'AbortError') msg(`저장하지 못했습니다: ${e.message || e}`, true);
    }
  };
  q('#rc-txt').onclick = async () => {
    if (!cur?.segments?.length) return;
    const head = [`회의명: ${cur.title || ''}`, `일자: ${kdate(cur.date) || ''}`, `녹음: ${cur.fileName || ''} (${dur(cur.durationSec)})`, '※ 자동 전사 — 오인식이 있을 수 있음', ''];
    const blob = new Blob([`﻿${[...head, ...cur.segments].join('\r\n')}`], { type: 'text/plain' });
    try { msg(await saveFile(nameOf('전사문', 'txt'), blob, { description: '텍스트', accept: { 'text/plain': ['.txt'] } })); } catch (e) {
      if (e.name !== 'AbortError') msg(`저장하지 못했습니다: ${e.message || e}`, true);
    }
  };
  q('#rc-tomin').onclick = () => {
    if (!cur?.minutes) return;
    const gist = (cur.minutes.gist.length ? cur.minutes.gist : cur.minutes.decisions).join('\n');
    close();
    toMinutes?.({ topic: q('#rc-title').value.trim() || cur.title || cur.minutes.title, gist, date: cur.date });
  };
  q('#rc-redo').onclick = async () => {
    if (!cur?.segments?.length || running) return;
    if (!confirm('지금 회의 정보(회의명·참석자)로 회의록을 다시 쓸까요? 전사문은 그대로 씁니다.')) return;
    stopAsked = false;
    busy(true);
    try { await writeMinutes(await import('./ai.js')); } catch (e) { msg(`다시 쓰지 못했습니다: ${String(e.message || e).slice(-200)}`, true); } finally { busy(false); }
  };

  q('#rc-go').onclick = run;
  q('#rc-stop').onclick = () => { stopAsked = true; q('#rc-pmsg').textContent = '지금 조각이 끝나면 멈춥니다…'; };
  const close = () => {
    if (running && !confirm('아직 처리 중입니다. 닫으면 멈춥니다(받아 적은 조각은 남음). 닫을까요?')) return;
    stopAsked = true;
    keepAwake(false);
    root.remove();
  };
  q('#rc-x').onclick = close;
  q('#rc-close').onclick = close;
  q('#rc-date').value = ymd(Date.now());
  if (firstFile) setFile(firstFile);
}
