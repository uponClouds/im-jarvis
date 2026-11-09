import { readFileSync } from 'node:fs';

/** The panel's static page: shell, script and style, served as-is (no data inside). */
const read = (name: string) => readFileSync(new URL(`./panel/${name}`, import.meta.url), 'utf8');

export const panelHtml = read('index.html');
export const panelJs = read('panel.js');
export const panelCss = read('panel.css');
