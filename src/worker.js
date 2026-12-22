import { DurableObject } from "cloudflare:workers";

export class VoiceRoom extends DurableObject {
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    this.broadcastPeers();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws && peer.readyState === 1) {
        try {
          peer.send(message);
        } catch (e) {}
      }
    }
  }

  async webSocketClose(ws) {
    try { ws.close(); } catch (e) {}
    this.broadcastPeers();
  }

  async webSocketError(ws) {
    try { ws.close(); } catch (e) {}
    this.broadcastPeers();
  }

  broadcastPeers() {
    const sockets = this.ctx.getWebSockets();
    const msg = JSON.stringify({ type: "peers", count: sockets.length });
    for (const peer of sockets) {
      if (peer.readyState === 1) {
        try { peer.send(msg); } catch (e) {}
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // مسیر WebSocket تماس صوتی
    if (url.pathname === "/ws") {
      const room = (url.searchParams.get("room") || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!room) return new Response("Invalid room", { status: 400 });
      const id = env.ROOMS.idFromName(room);
      return env.ROOMS.get(id).fetch(request);
    }

    // صفحه اصلی تماس صوتی
    const initialRoom = (url.searchParams.get("room") || "").replace(/[^a-zA-Z0-9_-]/g, "");
    return new Response(renderHtml(initialRoom), {
      headers: { "Content-Type": "text/html; charset=utf-8" }
    });
  }
};

function renderHtml(initialRoom) {
  return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>تماس صوتی آنلاین</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: Tahoma, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { width: 100%; max-width: 380px; background: #1e293b; padding: 28px 22px; border-radius: 18px; box-shadow: 0 12px 30px rgba(0,0,0,.35); text-align: center; }
    h2 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0 0 18px; color: #94a3b8; font-size: 13px; }
    input { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid #334155; background: #0f172a; color: #fff; font-size: 16px; text-align: center; margin-bottom: 10px; }
    button { width: 100%; padding: 12px; border: 0; border-radius: 10px; font-size: 15px; cursor: pointer; margin-top: 8px; font-family: inherit; }
    #btnJoin { background: #16a34a; color: #fff; }
    #btnCopy { background: #334155; color: #e2e8f0; font-size: 13px; }
    #btnMute { background: #f59e0b; color: #111; display: none; }
    #btnEnd  { background: #dc2626; color: #fff; display: none; }
    #status  { margin-top: 16px; padding: 10px; border-radius: 10px; background: #0f172a; color: #38bdf8; font-size: 13px; line-height: 1.8; }
  </style>
</head>
<body>
  <div class="card">
    <h2>تماس صوتی آنلاین</h2>
    <p>کد اتاق را وارد کنید و روی ورود بزنید</p>

    <input id="roomInput" type="text" inputmode="numeric" placeholder="کد اتاق (مثلاً 1234)" value="${initialRoom}">
    <button id="btnJoin">ورود به تماس صوتی</button>
    <button id="btnCopy">کپی لینک این اتاق</button>
    <button id="btnMute">بستن میکروفون</button>
    <button id="btnEnd">قطع تماس</button>

    <div id="status">آماده برقراری تماس</div>
  </div>

  <script>
    const TARGET_RATE = 16000;
    let ws = null;
    let audioCtx = null;
    let localStream = null;
    let processor = null;
    let isMuted = false;
    let nextPlayTime = 0;

    const roomInput = document.getElementById("roomInput");
    const btnJoin   = document.getElementById("btnJoin");
    const btnCopy   = document.getElementById("btnCopy");
    const btnMute   = document.getElementById("btnMute");
    const btnEnd    = document.getElementById("btnEnd");
    const statusEl  = document.getElementById("status");

    function downsampleTo16k(float32Data, inputRate) {
      if (inputRate === TARGET_RATE) {
        const out = new Int16Array(float32Data.length);
        for (let i = 0; i < float32Data.length; i++) {
          const s = Math.max(-1, Math.min(1, float32Data[i]));
          out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        return out;
      }
      const ratio = inputRate / TARGET_RATE;
      const newLen = Math.floor(float32Data.length / ratio);
      const out = new Int16Array(newLen);
      for (let i = 0; i < newLen; i++) {
        const idx = i * ratio;
        const i0 = Math.floor(idx);
        const i1 = Math.min(i0 + 1, float32Data.length - 1);
        const frac = idx - i0;
        const sample = float32Data[i0] * (1 - frac) + float32Data[i1] * frac;
        const s = Math.max(-1, Math.min(1, sample));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return out;
    }

    function playPcm16(arrayBuffer) {
      if (!audioCtx || audioCtx.state === "closed") return;
      const int16 = new Int16Array(arrayBuffer);
      if (int16.length === 0) return;
      const float32 = new Float32Array(int16.length);
      for (let i = 0; i < int16.length; i++) {
        float32[i] = int16[i] / 0x8000;
      }
      const buffer = audioCtx.createBuffer(1, float32.length, TARGET_RATE);
      buffer.copyToChannel(float32, 0);
      const src = audioCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(audioCtx.destination);

      const now = audioCtx.currentTime;
      if (nextPlayTime < now || nextPlayTime - now > 0.35) {
        nextPlayTime = now + 0.06;
      }
      src.start(nextPlayTime);
      nextPlayTime += buffer.duration;
    }

    function cleanup(msg) {
      if (processor) { try { processor.disconnect(); } catch (e) {} processor = null; }
      if (localStream) { localStream.getTracks().forEach(t => t.stop()); localStream = null; }
      if (audioCtx) { try { audioCtx.close(); } catch (e) {} audioCtx = null; }
      if (ws) { try { ws.close(); } catch (e) {} ws = null; }
      isMuted = false;
      nextPlayTime = 0;

      roomInput.disabled = false;
      btnJoin.style.display = "block";
      btnMute.style.display = "none";
      btnMute.textContent = "بستن میکروفون";
      btnEnd.style.display = "none";
      statusEl.textContent = msg;
    }

    btnJoin.onclick = async () => {
      const room = roomInput.value.trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (!room) {
        statusEl.textContent = "لطفاً یک کد اتاق وارد کنید.";
        return;
      }

      try {
        statusEl.textContent = "در حال دریافت دسترسی میکروفون...";
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false
        });

        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AudioCtx();
        await audioCtx.resume();

        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        ws = new WebSocket(proto + "//" + location.host + "/ws?room=" + encodeURIComponent(room));
        ws.binaryType = "arraybuffer";

        ws.onopen = () => {
          roomInput.disabled = true;
          btnJoin.style.display = "none";
          btnMute.style.display = "block";
          btnEnd.style.display  = "block";
          statusEl.textContent = "متصل به اتاق " + room + " — منتظر نفر دوم...";

          const source = audioCtx.createMediaStreamSource(localStream);
          processor = audioCtx.createScriptProcessor(4096, 1, 1);
          const silentGain = audioCtx.createGain();
          silentGain.gain.value = 0;

          processor.onaudioprocess = (e) => {
            if (isMuted || !ws || ws.readyState !== 1) return;
            const input = e.inputBuffer.getChannelData(0);
            const pcm16 = downsampleTo16k(input, audioCtx.sampleRate);
            ws.send(pcm16.buffer);
          };

          source.connect(processor);
          processor.connect(silentGain);
          silentGain.connect(audioCtx.destination);
        };

        ws.onmessage = (e) => {
          if (typeof e.data === "string") {
            try {
              const info = JSON.parse(e.data);
              if (info.type === "peers") {
                statusEl.textContent = info.count > 1
                  ? "تماس برقرار است (" + info.count + " نفر در اتاق " + room + ")"
                  : "متصل به اتاق " + room + " — منتظر نفر دوم...";
              }
            } catch (err) {}
          } else {
            playPcm16(e.data);
          }
        };

        ws.onclose = () => {
          if (ws) cleanup("اتصال قطع شد");
        };

        ws.onerror = () => {
          cleanup("خطا در اتصال به سرور تماس");
        };
      } catch (err) {
        cleanup("خطا در دسترسی میکروفون: " + err.message);
      }
    };

    btnCopy.onclick = async () => {
      const val = roomInput.value.trim().replace(/[^a-zA-Z0-9_-]/g, "") || "1234";
      roomInput.value = val;
      const link = location.origin + "/?room=" + encodeURIComponent(val);
      try {
        await navigator.clipboard.writeText(link);
        statusEl.textContent = "لینک اتاق کپی شد؛ برای نفر دوم بفرستید.";
      } catch (e) {
        prompt("این لینک را کپی کنید:", link);
      }
    };

    btnMute.onclick = () => {
      isMuted = !isMuted;
      btnMute.textContent = isMuted ? "باز کردن میکروفون" : "بستن میکروفون";
    };

    btnEnd.onclick = () => cleanup("تماس قطع شد");
  </script>
</body>
</html>`;
}
