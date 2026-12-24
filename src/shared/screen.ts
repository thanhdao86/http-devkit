export interface ScreenConfig {
  /** WebCodecs codec string, or 'png' for the screenshot fallback */
  codec: string;
  /** encoded image size */
  width: number;
  height: number;
  /** device screen size in pixels, used to map clicks to `input` coordinates */
  deviceWidth: number;
  deviceHeight: number;
}

export type ScreenInput =
  | { action: 'tap'; x: number; y: number }
  | { action: 'swipe'; x1: number; y1: number; x2: number; y2: number; ms: number }
  | { action: 'key'; code: number }
  | { action: 'text'; text: string };
