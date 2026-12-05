import { webMain } from './webLib.ts';

// Launcher for `npm run web`. The logic is in `webLib.ts`.
const code = await webMain(process.argv.slice(2), process.env);

// Let the printed text leave before exiting, so nothing is cut off.
process.stdout.write('', () => process.exit(code));
