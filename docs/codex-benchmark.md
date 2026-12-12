# Codex memory benchmark

On 12 December 2026, the 96-turn session passed the 95% cached-input target. It missed 99%.
The first 40 turns reached 92.95%. Session length matters because the first request and a later view change incurred cold reads.

## Workload

Run `npm run bench:codex` from the checkout with Pi logged in to OpenAI Codex.
This consumes subscription capacity. The runs used Node 26.12.1 and Pi 1.6.0 on the changes based on `f77c5bb`.

The test writes 320 synthetic migration records with random release references. It builds an eight-way summary tree and reopens it in Pi.
GPT-6.3 Astra medium answers questions with message IDs and access to zoom. The compactor requests Astra low with Fast mode.
The log preserves original messages. The summary tree limits the context sent to the model.
After shutdown, the test reopens the log and retrieves every original.

## Measurements

The cache rate divides cached tokens by all input tokens across requests. It includes cold starts, tool calls and seed summaries.

| Run | Calls | Input | Cached input | Output | Cache rate | API estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Full context, 40 turns | 147 | 2,593,012 | 1,956,864 | 8,690 | 75.47% | $10.92 |
| Child summaries only, first 40 turns | 146 | 2,124,737 | 1,975,040 | 10,535 | 92.95% | $3.30 |
| Child summaries only, all 96 turns | 291 | 5,668,377 | 5,456,384 | 15,795 | 96.26% | $5.72 |
| Main portion of 96 turns | 192 | 5,582,899 | 5,456,384 | 2,702 | 97.73% | $3.30 |
| Compactor portion of 96 turns | 99 | 85,478 | 0 | 13,093 | 0% | $2.42 |

The second run took 7 minutes 42 seconds. Its first 40 turns are included in the 96-turn total.
Each configuration ran once with different random references. The 40-turn baseline used `contextFreeMerges: false`.
The new profile omits the surrounding chat for upper merges. This reduces uncached input. The compactor reported no cache reads in either run.

Both runs answered every guided question correctly and recovered 320/320 originals.
A separate local ranked search replay queried the original 320 messages without passing message IDs.
For “migration N release reference,” the correct record ranked first in 57/320 queries before the fix and 320/320 afterward.
“Migration N for shard” scored 320/320 both times. These checks cover numbered lookups. They do not measure unrestricted project recall or long idle periods.

## Pricing

[OpenAI API pricing](https://developers.openai.com/api/docs/pricing) lists $8 per million uncached input tokens, $0.40 per million cached input tokens and $40 per million output tokens.
Fast doubles these rates. No separate cache writes appeared. The estimate assumes the requested tier because Pi did not confirm Fast fulfillment.
The two runs and two smoke requests used 8,263,059 input and 24,497 output tokens, equivalent to $16.65.
This excludes development and review conversations. The subscription bill cannot be inferred from these measurements.
