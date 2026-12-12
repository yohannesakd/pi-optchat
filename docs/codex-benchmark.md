# Codex memory benchmark

Both 96-turn sessions on 12 December 2026 passed 95% cached input. The results were 96.26% and 95.78%. Neither reached 99%.
The first 40 turns reached 92.95% and 93.05%. Session length matters because the first request and a later view change incurred cold reads.

## Workload

Run `npm run bench:codex` from the checkout with Pi logged in to OpenAI Codex.
This consumes subscription capacity. The runs used Node 26.12.1 and Pi 1.6.0 on the changes based on `f77c5bb`.

The standard test writes 320 synthetic migration records with deterministic release references. It builds an eight-way summary tree and reopens it in Pi.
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
The initial runs used different random references. The 40-turn baseline used `contextFreeMerges: false`.
The new profile omits the surrounding chat for upper merges. This reduces uncached input. The compactor reported no cache reads in either run.

Both runs answered every guided question correctly and recovered 320/320 originals.
A separate local ranked search replay queried the original 320 messages without passing message IDs.
For “migration N release reference,” the correct record ranked first in 57/320 queries before the fix and 320/320 afterward.
“Migration N for shard” scored 320/320 both times. These checks cover numbered lookups. They do not measure unrestricted project recall or long idle periods.

## Repeatable checks

The updated benchmark derives release references from the record number. It checks the profile settings before the first call.
The standard run checks the 95% threshold after 96 questions. The shorter workloads report cache use without applying that threshold.

| Workload | Input | Cached input | Output | Cache rate | Pi estimate | Requested tiers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Full context, 40 turns | 2,589,560 | 1,929,472 | 8,575 | 74.51% | $6.40 | $11.07 |
| Child summaries only, first 40 turns | 2,116,972 | 1,969,792 | 10,093 | 93.05% | $2.37 | $3.23 |
| Child summaries only, all 96 turns | 5,648,320 | 5,409,920 | 15,532 | 95.78% | $4.69 | $5.88 |
| Long records, 10 turns | 722,963 | 517,632 | 9,096 | 71.60% | $2.21 | $3.95 |

- `npm run bench:codex` answered 96/96 correctly with zero retries. The first 40 turns are included in this total.
  The main model reused 97.23% of 5,563,164 input tokens. The compactor reused 1.20% of 85,156 input tokens.
  Pi estimated $3.51 for chat and $1.19 for compaction. Fast pricing would raise the compaction estimate to $2.37.
- `npm run bench:codex -- baseline` includes the chat in each merge. The model answered 40/40 questions correctly.
- `npm run bench:codex -- long` seeded 384 messages totaling 343,589 bytes. It summarized ten oversized messages and folded the view before the first question.
  The model answered 10/10 correctly. Main calls reused 93.93% of input. The compactor reused 8.72%.
- All three checks recovered every original and ranked each record first in the local index replay. The model received message IDs. It did not use ranked search.

The first long fixture stopped before questions. Its 279,155 original bytes shrank to 123,365 view bytes, below the 128,000-byte fold threshold.
That attempt used 148,121 input and 6,849 output tokens ($2.92 at requested tiers).
A separate standard attempt stopped on a WebSocket error after 47 answers. It used 2,501,279 input and 10,968 output tokens ($3.71).
The benchmark now uses Pi’s normal retry policy. A failed run prints the path to its retained temporary profile.

## Pricing

[OpenAI API pricing](https://developers.openai.com/api/docs/pricing) lists $8 per million uncached input tokens, $0.40 per million cached input tokens and $40 per million output tokens.
Fast doubles these rates. No separate cache writes appeared. The estimate assumes the requested tier because Pi did not confirm Fast fulfillment.
The Codex model catalog on this host lists a default window of 272,000 tokens. The profile uses that window.
The [Astra model page](https://developers.openai.com/api/docs/models/gpt-6.3-astra) specifies a 128,000-token output limit.
The image resize settings follow Pi’s existing Astra adapter. The benchmark tested text only.

The initial two runs and two smoke requests used 8,263,059 input and 24,497 output tokens, equivalent to $16.65.
All benchmark attempts and smoke requests together used 19,873,302 input and 75,517 output tokens, equivalent to $44.19 at requested tiers.
This excludes development and review conversations. The subscription bill cannot be inferred from these measurements.
