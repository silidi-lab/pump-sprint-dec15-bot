// Entrypoint the grader runs: node main.ts, speaking agent-fun/replay/v2
// (hello, then one orders reply per batch, by slot) through the vendored
// shim. All decisions live in strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
