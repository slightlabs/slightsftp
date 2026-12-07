/** Types for type-checking src/web-shim.js (see tsconfig.gui-shim.json). */
interface Window {
  ipcRenderer?: { invoke(channel: string, ...args: unknown[]): Promise<any>; on(channel: string, listener: (...args: any[]) => void): void };
  electron?: any;
  wsConnection?: WebSocket | null;
  wsHandlers?: Record<string, Array<(...args: any[]) => void>>;
}
