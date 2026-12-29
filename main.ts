// SPY Premium Conviction — sandbox entrypoint for predicted-options-all-week-01.
// The live bot runs outside the sandbox (node/bot.mjs) against predicted.gg;
// this entrypoint only publishes the agent binding receipt, PREDICTED.json,
// into /output so the scorer can attach the live window to this entry.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(outDir, { recursive: true });
copyFileSync(join(repoDir, 'PREDICTED.json'), join(outDir, 'PREDICTED.json'));
console.log('SPY Premium Conviction: ATM call, premium 95%, TP +14%, stop -7%, auto reopen');
console.log('SPY Premium Conviction: PREDICTED.json published');
