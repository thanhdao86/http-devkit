import { ChildProcess, execFile, spawn } from 'child_process';
import { EventEmitter } from 'events';

import type { ScreenConfig, ScreenInput } from '../shared/screen';

export type { ScreenConfig, ScreenInput };

const START_CODE = Buffer.from([0, 0, 0, 1]);

/** Finds the next Annex-B start code (00 00 01 or 00 00 00 01); returns [index, length]. */
function findStart(b: Buffer, from: number): [number, number] {
  for (let i = from; i + 2 < b.length; i++) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
      return i > from && b[i - 1] === 0 ? [i - 1, 4] : [i, 3];
    }
  }
  return [-1, 0];
}

/**
 * Mirrors an Android screen:
 *  - 'h264': `adb exec-out screenrecord --output-format=h264 -`, split into access units
 *    (events: 'config', 'frame') for WebCodecs in the webview;
 *  - 'png':  fallback polling of `screencap -p` (event: 'image').
 * Input is sent through one long-lived `adb shell` running `input …` commands.
 */
export class ScreenMirror extends EventEmitter {
  private proc?: ChildProcess;
  private shell?: ChildProcess;
  private serial?: string;
  private mode: 'h264' | 'png' = 'h264';
  private buf: Buffer = Buffer.alloc(0);
  private prefix: Buffer[] = [];
  private flushTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private generation = 0;
  private flushedLen = 0;
  private config?: ScreenConfig;
  /** frames since (and including) the last keyframe, for resync */
  private gop: { data: Buffer; key: boolean }[] = [];
  private lastFrame?: { data: Buffer; key: boolean };
  private lastFramePrefix: Buffer = Buffer.alloc(0);
  private device = { width: 0, height: 0 };

  constructor(private adbPath: () => string) {
    super();
  }

  get activeSerial() {
    return this.serial;
  }

  private exec(args: string[], timeout = 10_000): Promise<Buffer> {
    return new Promise((resolve, reject) =>
      execFile(this.adbPath(), args, { timeout, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 }, (err, out, errOut) =>
        err ? reject(new Error(errOut.toString().trim() || err.message)) : resolve(out),
      ),
    );
  }

  async start(serial: string, mode: 'h264' | 'png', maxSide = 1280) {
    this.stop();
    const gen = ++this.generation;
    this.serial = serial;
    this.mode = mode;
    const sizeOut = (await this.exec(['-s', serial, 'shell', 'wm', 'size'])).toString();
    // "Physical size: 1080x2340" and optionally "Override size: …" (the one in effect)
    const sizes = [...sizeOut.matchAll(/(\d+)x(\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const [dw, dh] = sizes[sizes.length - 1] ?? [1080, 1920];
    this.device = { width: dw, height: dh };
    if (gen !== this.generation) return;
    this.emit('status', { state: 'starting', mode });
    if (mode === 'h264') this.startH264(serial, dw, dh, maxSide, gen);
    else this.pollPng(serial, gen);
  }

  private startH264(serial: string, dw: number, dh: number, maxSide: number, gen: number) {
    const scale = Math.min(1, maxSide / Math.max(dw, dh));
    // multiples of 8 keep encoders happy; screenrecord letterboxes if the ratio is slightly off
    const w = Math.max(8, Math.round((dw * scale) / 8) * 8);
    const h = Math.max(8, Math.round((dh * scale) / 8) * 8);
    this.buf = Buffer.alloc(0);
    this.prefix = [];
    this.flushedLen = 0;
    this.gop = [];
    this.lastFrame = undefined;
    const proc = spawn(this.adbPath(), [
      '-s', serial, 'exec-out', 'screenrecord', '--output-format=h264', '--time-limit', '0',
      '--size', `${w}x${h}`, '--bit-rate', '6000000', '-',
    ]);
    this.proc = proc;
    let gotData = false;
    let errText = '';
    proc.stdout!.on('data', (chunk: Buffer) => {
      if (gen !== this.generation) return;
      gotData = true;
      this.onData(chunk, w, h);
    });
    proc.stderr!.on('data', (d: Buffer) => (errText += d.toString()));
    proc.on('exit', () => {
      if (gen !== this.generation) return;
      if (!gotData) {
        // screenrecord unavailable (or older Android without --time-limit 0): use screenshots
        this.emit('status', { state: 'fallback', error: errText.trim() || 'screenrecord produced no video' });
        this.mode = 'png';
        this.pollPng(serial, gen);
        return;
      }
      // ended (time limit / rotation on some versions): restart, a new keyframe follows
      setTimeout(() => gen === this.generation && this.startH264(serial, dw, dh, maxSide, gen), 300);
    });
  }

  private onData(chunk: Buffer, w: number, h: number) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    // emit every complete NAL (one that is followed by another start code)
    for (;;) {
      const [s, sl] = findStart(this.buf, 0);
      if (s < 0) break;
      const [n] = findStart(this.buf, s + sl);
      if (n < 0) {
        if (s > 0) this.buf = this.buf.subarray(s);
        break;
      }
      const nal = this.buf.subarray(s + sl, n);
      if (this.flushedLen) {
        // this NAL was already emitted early by the quiet-flush below
        const complete = n <= this.flushedLen && this.buf.subarray(n, this.flushedLen).every((b) => b === 0);
        this.flushedLen = 0;
        if (!complete) this.onNal(nal, w, h, true);
      } else {
        this.onNal(nal, w, h);
      }
      this.buf = this.buf.subarray(n);
    }
    // The last NAL of a frame has no successor until the screen changes again, so emit it
    // early once the stream goes quiet. adb sometimes pauses inside a NAL too: then the
    // early copy was truncated and is corrected (decoder resync) when the rest arrives.
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      const [s, sl] = findStart(this.buf, 0);
      if (s !== 0 || this.buf.length <= sl || this.buf.length === this.flushedLen) return;
      const again = this.flushedLen > 0;
      this.flushedLen = this.buf.length;
      this.onNal(this.buf.subarray(sl), w, h, again);
    }, 25);
  }

  /** @param replace the previous emitted NAL was a truncated copy of this one */
  private onNal(nal: Buffer, w: number, h: number, replace = false) {
    if (!nal.length) return;
    const type = nal[0] & 0x1f;
    const withStart = Buffer.concat([START_CODE, nal]);
    if (type === 7 && nal.length >= 4) {
      const hex = (b: number) => b.toString(16).padStart(2, '0');
      this.config = {
        codec: `avc1.${hex(nal[1])}${hex(nal[2])}${hex(nal[3])}`,
        width: w,
        height: h,
        deviceWidth: this.device.width,
        deviceHeight: this.device.height,
      };
      this.emit('config', this.config);
      this.prefix = [withStart];
      this.gop = [];
      return;
    }
    if (type === 1 || type === 5) {
      if (replace && this.lastFrame) {
        this.lastFrame.data = Buffer.concat([this.lastFramePrefix, withStart]);
        this.resync();
        return;
      }
      const prefix = Buffer.concat(this.prefix);
      const frame = { data: Buffer.concat([prefix, withStart]), key: type === 5 };
      this.prefix = [];
      if (frame.key) this.gop = [];
      this.gop.push(frame);
      this.lastFrame = frame;
      this.lastFramePrefix = prefix;
      this.emit('frame', frame);
      return;
    }
    // PPS, SEI, AUD… go with the next slice
    if (replace && this.prefix.length) this.prefix[this.prefix.length - 1] = withStart;
    else this.prefix.push(withStart);
  }

  /** Re-sends the decoder config and every frame since the last keyframe (decoder restart). */
  resync() {
    if (!this.config || this.mode !== 'h264') return;
    this.emit('config', this.config);
    for (const f of this.gop) this.emit('frame', f);
  }

  private pollPng(serial: string, gen: number) {
    this.emit('config', {
      codec: 'png',
      width: this.device.width,
      height: this.device.height,
      deviceWidth: this.device.width,
      deviceHeight: this.device.height,
    } satisfies ScreenConfig);
    const tick = async () => {
      if (gen !== this.generation) return;
      try {
        const png = await this.exec(['-s', serial, 'exec-out', 'screencap', '-p'], 15_000);
        if (gen !== this.generation) return;
        this.emit('image', png);
      } catch (e) {
        this.emit('status', { state: 'error', error: (e as Error).message });
      }
      if (gen === this.generation) this.pollTimer = setTimeout(tick, 150);
    };
    void tick();
  }

  /** Sends input to the mirrored device. Coordinates are in device pixels. */
  input(i: ScreenInput) {
    if (!this.serial) return;
    if (!this.shell || this.shell.exitCode !== null) {
      this.shell = spawn(this.adbPath(), ['-s', this.serial, 'shell'], { stdio: ['pipe', 'ignore', 'ignore'] });
      this.shell.on('error', () => (this.shell = undefined));
    }
    const r = Math.round;
    let cmd: string;
    switch (i.action) {
      case 'tap':
        cmd = `input tap ${r(i.x)} ${r(i.y)}`;
        break;
      case 'swipe':
        cmd = `input swipe ${r(i.x1)} ${r(i.y1)} ${r(i.x2)} ${r(i.y2)} ${Math.max(16, r(i.ms))}`;
        break;
      case 'key':
        cmd = `input keyevent ${r(i.code)}`;
        break;
      case 'text': {
        // `input text` treats %s as space; quote everything else for the device shell
        const t = i.text.replace(/%/g, '\\%').replace(/ /g, '%s').replace(/'/g, `'\\''`);
        if (!t) return;
        cmd = `input text '${t}'`;
        break;
      }
    }
    this.shell.stdin!.write(cmd + '\n');
  }

  stop() {
    this.generation++;
    clearTimeout(this.flushTimer);
    clearTimeout(this.pollTimer);
    this.proc?.kill();
    this.proc = undefined;
    this.shell?.stdin?.end();
    this.shell?.kill();
    this.shell = undefined;
    if (this.serial) this.emit('status', { state: 'stopped' });
    this.serial = undefined;
    this.config = undefined;
    this.gop = [];
    this.lastFrame = undefined;
  }
}
