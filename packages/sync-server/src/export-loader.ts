// The project and SVG document workspace exports are TypeScript in both
// development and production. Register their loader inside the worker only.
import { register } from 'tsx/esm/api';
register();
await import('./export-worker.js');
