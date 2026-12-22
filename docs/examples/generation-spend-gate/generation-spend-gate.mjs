// Asks before a generation takes its Turn past ASK_ABOVE_USD: spent + pending + this quote.
import { readFileSync } from "node:fs";

const { ask, context, request, quoteUsd, turn } = JSON.parse(readFileSync(0, "utf8"));

if (ask) {
  if (ask.answers.go?.choice === "ok") process.exit(0);
  console.error("The user did not confirm this generation");
  process.exit(2);
}
// Without a Turn a person submitted it themselves; without an answerer an ask would only block it.
if (!turn || !context.canAsk) process.exit(0);

// A price that is not known is asked about, never taken as free.
const known = quoteUsd !== null && turn.pendingUsd !== null;
const used = turn.spentUsd + (turn.pendingUsd ?? 0);
if (known && used + quoteUsd <= Number(process.env.ASK_ABOVE_USD)) process.exit(0);

const usd = (amount) => `$${amount.toFixed(2)}`;
const cost = quoteUsd === null ? "at a price that is not known yet" : `for up to ${usd(quoteUsd)}`;
console.log(JSON.stringify({
  ask: {
    questions: {
      go: {
        type: "choice",
        instructions: `This reply has used ${usd(used)}. Generate with ${request.model} ${cost}?`,
        criteria: { ok: "Generate", stop: "Don't generate" },
      },
    },
  },
}));
