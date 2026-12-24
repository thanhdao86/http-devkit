import type { ToExtension } from '../../src/shared/protocol';

declare function acquireVsCodeApi(): {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const api = acquireVsCodeApi();

export function send(msg: ToExtension) {
  api.postMessage(msg);
}

/** UI preferences kept by VS Code across reloads of the panel. */
export interface UiState {
  showScreen?: boolean;
  screenWidth?: number;
  screenSerial?: string | null;
}

export function loadUi(): UiState {
  return (api.getState() as UiState) ?? {};
}

export function saveUi(patch: UiState) {
  api.setState({ ...loadUi(), ...patch });
}
