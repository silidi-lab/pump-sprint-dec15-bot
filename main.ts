// Grader entrypoint (node main.ts). The vendored shim speaks the
// replay protocol: a hello first, then one orders reply per batch,
// keyed by slot. Every trading decision lives in strategy.ts; this
// file only wires the default parameters into the runner.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy({ ...DEFAULT_PARAMS });

await runBot(strategy);
