/**
 * Types for type-checking the GUI scripts (src/renderer.js, src/gui/*.js, src/web-shim.js)
 * with `npm run typecheck:gui`. They are plain browser JavaScript, so this
 * file only describes what they share with the page and with each other.
 */

interface Window {
  /** desktop app: the preload bridge (preload.ts) */
  api?: { desktop?: boolean; invoke(channel: string, ...args: unknown[]): Promise<any>; on(channel: string, listener: (...args: any[]) => void): void };
  /** browser GUI: the REST shim (web-shim.js) */
  ipcRenderer?: { invoke(channel: string, ...args: unknown[]): Promise<any>; on(channel: string, listener: (...args: any[]) => void): void };
  electron?: any;
  /** Electron's require, present only in the old non-isolated renderer */
  require?: (module: string) => any;
  wsConnection?: WebSocket | null;
  wsHandlers?: Record<string, Array<(...args: any[]) => void>>;
}

/** Electron's require, present only in the old non-isolated renderer. */
declare function require(module: string): any;

/*
 * The scripts read form controls found by id or name (`.value`, `.checked`,
 * `form.elements`) without narrowing each lookup. Declaring those fields on
 * the general element types keeps the check on what matters (undefined names,
 * wrong arguments, typos in calls) without a cast on every lookup.
 */
interface Element {
  value: any;
  checked: boolean;
  disabled: boolean;
  dataset: DOMStringMap;
  style: CSSStyleDeclaration;
}
interface HTMLElement {
  value: any;
  checked: boolean;
  disabled: boolean;
  required: boolean;
  placeholder: string;
  href: string;
  width: number;
  height: number;
  elements: any;
  reset(): void;
  select(): void;
  getContext(kind: '2d'): CanvasRenderingContext2D | null;
}
interface EventTarget {
  elements: any;
  value: any;
  reset(): void;
}
interface RadioNodeList { checked: boolean; disabled: boolean }
/** Every form field the scripts read through FormData is a text field. */
interface FormData { get(name: string): string | null }
