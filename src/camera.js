// 앱 안 카메라 — 휴대폰 카메라 앱으로 넘어가지 않고 이 화면에서 바로 촬영
// (카메라 앱으로 넘어가면 안드로이드가 메모리 확보를 위해 크롬을 닫아
//  "메모리가 부족하여 이전 작업을 완료하지 못했습니다"가 뜨고 사진이 사라지는 문제를 피함)
import { loadBitmap } from './image.js';

export const cameraSupported = () => !!navigator.mediaDevices?.getUserMedia;

/**
 * @returns {Promise<ImageBitmap|HTMLCanvasElement|null>} 찍은 사진 · 닫으면 null
 * 카메라를 쓸 수 없으면 Error('unavailable')
 */
export async function openCamera() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
    });
  } catch (e) {
    const err = new Error('unavailable');
    err.cause = e;
    throw err;
  }
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() || {};

  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.className = 'camera';
    root.innerHTML = `
      <video playsinline muted autoplay></video>
      <div class="cam-guide"><i></i></div>
      <div class="cam-top">
        <button class="cam-x" data-a="close" aria-label="닫기">✕</button>
        <span class="cam-title">영수증 촬영</span>
        <button class="cam-torch" data-a="torch" aria-label="플래시"${caps.torch ? '' : ' hidden'}>⚡</button>
      </div>
      <div class="cam-bottom">
        <p class="cam-hint">영수증이 테두리 안에 들어오게 맞춘 뒤 누르세요</p>
        <button class="cam-shutter" data-a="shot" aria-label="촬영"><span></span></button>
      </div>`;
    document.body.appendChild(root);
    document.body.classList.add('cropping');
    const video = root.querySelector('video');
    video.srcObject = stream;
    let torch = false;
    let busy = false;

    const stop = () => {
      stream.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
      root.remove();
      document.body.classList.remove('cropping');
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('popstate', onBack);
    };
    const done = (v) => { stop(); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') done(null); };
    document.addEventListener('keydown', onKey);
    // 휴대폰 '뒤로' 단추로 닫기
    history.pushState({ ybr: 'camera' }, '');
    const onBack = () => done(null);
    window.addEventListener('popstate', onBack);
    const closeByButton = () => { window.removeEventListener('popstate', onBack); history.back(); done(null); };

    async function shoot() {
      if (busy) return;
      busy = true;
      root.classList.add('flash');
      try {
        let photo = null;
        // ① 가능하면 카메라 최대 해상도로 (안드로이드 크롬)
        if ('ImageCapture' in window) {
          try {
            const ic = new window.ImageCapture(track);
            const blob = await ic.takePhoto(torch ? { fillLightMode: 'flash' } : {});
            photo = await loadBitmap(blob);
          } catch { /* 아래 방식 */ }
        }
        // ② 지원하지 않으면 화면(동영상) 한 장면을 그대로 저장
        if (!photo) {
          const c = document.createElement('canvas');
          c.width = video.videoWidth;
          c.height = video.videoHeight;
          c.getContext('2d').drawImage(video, 0, 0);
          photo = c;
        }
        window.removeEventListener('popstate', onBack);
        if (history.state?.ybr === 'camera') history.back();
        done(photo);
      } catch (e) {
        console.error('[YB-Receipt] 촬영 실패', e);
        busy = false;
        root.classList.remove('flash');
      }
    }

    root.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'close') return closeByButton();
      if (a === 'shot') return shoot();
      if (a === 'torch') {
        torch = !torch;
        try { await track.applyConstraints({ advanced: [{ torch }] }); } catch { torch = false; }
        e.target.closest('button').classList.toggle('on', torch);
      }
    });
  });
}
