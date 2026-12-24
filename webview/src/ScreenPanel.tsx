import { useEffect, useRef, useState } from 'react';
import type { ToWebview } from '../../src/shared/protocol';
import type { ScreenConfig, ScreenInput } from '../../src/shared/screen';
import type { DeviceInfo } from '../../src/shared/types';
import { send } from './vscode';

// Android key codes
const KEY = { BACK: 4, HOME: 3, RECENTS: 187, POWER: 26, VOL_UP: 24, VOL_DOWN: 25, ENTER: 66, DEL: 67, FORWARD_DEL: 112, TAB: 61, UP: 19, DOWN: 20, LEFT: 21, RIGHT: 22, ESCAPE: 111 };

const input = (i: ScreenInput) => send({ type: 'screenInput', input: i });

/**
 * Live view of a device screen (H.264 via WebCodecs, PNG fallback) that can be
 * clicked, swiped, scrolled and typed into.
 */
export function ScreenPanel(props: {
  devices: DeviceInfo[];
  serial: string | null;
  onSerial: (s: string) => void;
  onClose: () => void;
}) {
  const ready = props.devices.filter((d) => d.state === 'device');
  const serial = props.serial && ready.some((d) => d.serial === props.serial) ? props.serial : (ready[0]?.serial ?? null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const configRef = useRef<ScreenConfig | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const needKey = useRef(true);
  const ts = useRef(0);
  const [status, setStatus] = useState('');
  const [mode, setMode] = useState<'h264' | 'png'>(typeof VideoDecoder === 'undefined' ? 'png' : 'h264');

  // start/stop the stream for the selected device
  useEffect(() => {
    if (!serial) return;
    setStatus('Connecting…');
    send({ type: 'screenStart', serial, mode });
    return () => {
      send({ type: 'screenStop' });
      if (decoderRef.current?.state !== 'closed') decoderRef.current?.close();
      decoderRef.current = null;
    };
  }, [serial, mode]);

  useEffect(() => {
    const draw = (src: CanvasImageSource, w: number, h: number) => {
      const c = canvasRef.current;
      if (!c) return;
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      c.getContext('2d')!.drawImage(src, 0, 0, w, h);
      setStatus('');
    };
    const fallback = (why: string) => {
      setStatus(`Video decode unavailable (${why}) – using screenshots`);
      setMode('png');
    };
    // a broken frame closes the decoder: ask the extension to replay from the last keyframe,
    // and give up on video only if that keeps failing
    let errors: number[] = [];
    // some editor builds accept the codec but never output a frame: fall back after a while
    let gotOutput = false;
    let watchdog: number | undefined;
    const recover = (why: string) => {
      const now = Date.now();
      errors = errors.filter((t) => now - t < 10_000).concat(now);
      if (errors.length > 5) return fallback(why);
      needKey.current = true;
      send({ type: 'screenResync' });
    };
    const onMsg = (e: MessageEvent<ToWebview>) => {
      const m = e.data;
      if (m.type === 'screenConfig') {
        configRef.current = m.config;
        if (m.config.codec === 'png') return;
        if (decoderRef.current?.state !== 'closed') decoderRef.current?.close();
        needKey.current = true;
        const cfg: VideoDecoderConfig = { codec: m.config.codec, optimizeForLatency: true };
        // created synchronously: the keyframe follows this message immediately
        const dec = new VideoDecoder({
          output: (frame) => {
            gotOutput = true;
            window.clearTimeout(watchdog);
            draw(frame, frame.displayWidth, frame.displayHeight);
            frame.close();
          },
          error: (err) => {
            if (decoderRef.current !== dec) return;
            if (err.name === 'NotSupportedError') fallback(`${m.config.codec} not supported`);
            else recover(err.message);
          },
        });
        try {
          dec.configure(cfg);
          decoderRef.current = dec;
        } catch (err) {
          fallback(String(err));
        }
      } else if (m.type === 'screenFrame') {
        const dec = decoderRef.current;
        if (!dec || dec.state !== 'configured') return;
        if (needKey.current && !m.key) return;
        needKey.current = false;
        if (m.key && !gotOutput && watchdog === undefined) {
          watchdog = window.setTimeout(() => {
            if (!gotOutput) fallback('no frame decoded');
          }, 4000);
        }
        try {
          dec.decode(new EncodedVideoChunk({ type: m.key ? 'key' : 'delta', timestamp: (ts.current += 16_666), data: m.data }));
        } catch (err) {
          recover(String(err));
        }
      } else if (m.type === 'screenImage') {
        void createImageBitmap(new Blob([m.data as BlobPart], { type: 'image/png' })).then((bmp) => {
          draw(bmp, bmp.width, bmp.height);
          bmp.close();
        });
      } else if (m.type === 'screenStatus') {
        if (m.state === 'fallback') setStatus(`Using screenshots (${m.error ?? 'no video'})`);
        else if (m.state === 'error') setStatus(`Error: ${m.error}`);
      }
    };
    window.addEventListener('message', onMsg);
    return () => {
      window.removeEventListener('message', onMsg);
      window.clearTimeout(watchdog);
    };
  }, []);

  // ---- pointer → device coordinates (accounts for screenrecord letterboxing) ----
  const toDevice = (clientX: number, clientY: number) => {
    const c = canvasRef.current;
    const cfg = configRef.current;
    if (!c || !cfg || !c.width) return null;
    const r = c.getBoundingClientRect();
    const vx = ((clientX - r.left) / r.width) * c.width;
    const vy = ((clientY - r.top) / r.height) * c.height;
    const aspect = cfg.deviceWidth / cfg.deviceHeight;
    let cw = c.width, ch = c.height, ox = 0, oy = 0;
    if (c.width / c.height > aspect) {
      cw = c.height * aspect;
      ox = (c.width - cw) / 2;
    } else {
      ch = c.width / aspect;
      oy = (c.height - ch) / 2;
    }
    const x = ((vx - ox) / cw) * cfg.deviceWidth;
    const y = ((vy - oy) / ch) * cfg.deviceHeight;
    return {
      x: Math.max(0, Math.min(cfg.deviceWidth - 1, x)),
      y: Math.max(0, Math.min(cfg.deviceHeight - 1, y)),
    };
  };

  const down = useRef<{ x: number; y: number; cx: number; cy: number; t: number } | null>(null);
  const wheel = useRef({ acc: 0, timer: 0 as number | undefined });
  const text = useRef({ buf: '', timer: 0 as number | undefined });

  const flushText = () => {
    if (text.current.buf) input({ action: 'text', text: text.current.buf });
    text.current.buf = '';
  };

  return (
    <div className="screen-panel">
      <div className="screen-toolbar">
        <select value={serial ?? ''} onChange={(e) => props.onSerial(e.target.value)} disabled={!ready.length}>
          {ready.length === 0 && <option value="">No device</option>}
          {ready.map((d) => (
            <option key={d.serial} value={d.serial}>
              {d.model ?? d.serial}
            </option>
          ))}
        </select>
        <span className="muted small" title="h264 = live video, png = screenshot fallback">
          {mode}
        </span>
        <button className="icon right" title="Hide screen (⌘⌥S)" onClick={props.onClose}>
          ✕
        </button>
      </div>
      <div className="screen-view">
        {!serial ? (
          <div className="empty">Connect a device or start an emulator.</div>
        ) : (
          <canvas
            ref={canvasRef}
            tabIndex={0}
            className="screen-canvas"
            onContextMenu={(e) => {
              e.preventDefault();
              input({ action: 'key', code: KEY.BACK }); // right click = back
            }}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              const p = toDevice(e.clientX, e.clientY);
              if (!p) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              e.currentTarget.focus();
              down.current = { ...p, cx: e.clientX, cy: e.clientY, t: performance.now() };
            }}
            onPointerUp={(e) => {
              const d = down.current;
              down.current = null;
              const p = toDevice(e.clientX, e.clientY);
              if (!d || !p) return;
              const moved = Math.hypot(e.clientX - d.cx, e.clientY - d.cy) > 6;
              const ms = performance.now() - d.t;
              if (!moved && ms < 400) input({ action: 'tap', x: p.x, y: p.y });
              else if (!moved) input({ action: 'swipe', x1: d.x, y1: d.y, x2: d.x, y2: d.y, ms }); // long press
              else input({ action: 'swipe', x1: d.x, y1: d.y, x2: p.x, y2: p.y, ms: Math.min(ms, 1500) });
            }}
            onWheel={(e) => {
              const w = wheel.current;
              w.acc += e.deltaY;
              if (w.timer) return;
              const cx = e.clientX, cy = e.clientY;
              w.timer = window.setTimeout(() => {
                const p = toDevice(cx, cy);
                const cfg = configRef.current;
                if (p && cfg) {
                  const dist = Math.max(-0.6, Math.min(0.6, -w.acc / 1000)) * cfg.deviceHeight;
                  const y2 = Math.max(1, Math.min(cfg.deviceHeight - 1, p.y + dist));
                  input({ action: 'swipe', x1: p.x, y1: p.y, x2: p.x, y2, ms: 150 });
                }
                w.acc = 0;
                w.timer = undefined;
              }, 120);
            }}
            onKeyDown={(e) => {
              if (e.metaKey || e.ctrlKey) return; // let editor shortcuts / paste through
              const special: Record<string, number> = {
                Enter: KEY.ENTER, Backspace: KEY.DEL, Delete: KEY.FORWARD_DEL, Tab: KEY.TAB, Escape: KEY.BACK,
                ArrowUp: KEY.UP, ArrowDown: KEY.DOWN, ArrowLeft: KEY.LEFT, ArrowRight: KEY.RIGHT,
              };
              if (special[e.key] !== undefined) {
                e.preventDefault();
                flushText();
                input({ action: 'key', code: special[e.key] });
              } else if (e.key.length === 1) {
                e.preventDefault();
                text.current.buf += e.key;
                window.clearTimeout(text.current.timer);
                text.current.timer = window.setTimeout(flushText, 120);
              }
            }}
            onPaste={(e) => {
              const t = e.clipboardData.getData('text');
              if (t) input({ action: 'text', text: t });
            }}
          />
        )}
        {status && <div className="screen-status small">{status}</div>}
      </div>
      <div className="screen-nav">
        <button className="secondary" title="Back (right click / Esc)" onClick={() => input({ action: 'key', code: KEY.BACK })}>
          ◀
        </button>
        <button className="secondary" title="Home" onClick={() => input({ action: 'key', code: KEY.HOME })}>
          ●
        </button>
        <button className="secondary" title="Recent apps" onClick={() => input({ action: 'key', code: KEY.RECENTS })}>
          ■
        </button>
        <button className="icon" title="Volume down" onClick={() => input({ action: 'key', code: KEY.VOL_DOWN })}>
          🔉
        </button>
        <button className="icon" title="Volume up" onClick={() => input({ action: 'key', code: KEY.VOL_UP })}>
          🔊
        </button>
        <button className="icon" title="Power" onClick={() => input({ action: 'key', code: KEY.POWER })}>
          ⏻
        </button>
      </div>
      <div className="muted small screen-hint">Click = tap · drag = swipe · hold = long press · wheel = scroll · right click = back · type when focused</div>
    </div>
  );
}
