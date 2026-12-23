import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..', '..');

/** The dashboard's scripts in the order index.html loads them: gui/*.js, then renderer.js. */
export const DASHBOARD_SCRIPTS = [...fs.readFileSync(path.join(SRC, 'index.html'), 'utf8').matchAll(/<script src="([^"]+)"><\/script>/g)].map(m => m[1]);
export const readGuiFile = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8');

/** Every script and page of the GUI that calls the server. */
export const GUI_FILES = [...DASHBOARD_SCRIPTS, 'login.html'];
export const channelsUsedBy = (file: string) => [...new Set([...readGuiFile(file).matchAll(/ipcRenderer\.invoke\(\s*'([a-z-]+)'/g)].map(m => m[1]))];
