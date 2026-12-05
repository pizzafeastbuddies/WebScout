import { main } from './askLib.ts';

// Launcher for `npm run ask`. The logic is in `askLib.ts`.
const code = await main(process.argv.slice(2), process.env);

// Let the printed text leave before exiting, so nothing is cut off.
process.stdout.write('', () => process.exit(code));
