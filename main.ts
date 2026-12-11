// Tidepool entrypoint: hand the strategy to the vendored replay shim.
// The shim owns stdin/stdout; this file only wires the two together.

import { runBot } from './vendor/makefun-bot.ts';
import { Tidepool } from './strategy.ts';

const bot = new Tidepool();

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});
