# Codex memory benchmark

## Codex continuation in Pi

Two runs started from separate copies of the same 5,000-turn synthetic history. Each copy had 11,000 original records.
Each run used a live Pi session with GPT-6 Luna and reasoning off for both chat and compaction.
The synthetic history was generated in advance. These measurements cover the 60 new turns in each run.

Each of six rounds started with a bug report, a follow-up, a call to a simulated build tool, a multiline code review and a reviewer change.
Three questions tested the live conversation. Two tested the saved history. Questions named the project without giving a message number.
The scorer compared each trimmed reply with the expected value. Both runs used the same questions.

| Transport setting | Exact answers | Main input cached | Main after first request | Combined input cached | API estimate |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cached WebSocket | 30/30 | 96.14% | 97.42% | 94.986% | $0.02502 |
| Pi default (auto) | 30/30 | 97.86% | 99.16% | 97.12% | $0.02165 |

Both runs sent 64 incremental requests and two full requests over one WebSocket, with no retries.
The first run also had a cold read on turn 13. The logs do not establish why.
Both runs preserved all 11,000 originals and the six new reports. The first run preceded the final search and previous-exchange limit checks.
The results cannot establish a transport advantage or a minimum cache rate.

In the default run, Pi recorded 1,538,560 cached input tokens, 45,642 uncached input tokens and 3,400 output tokens.
Of the 13,227 compactor input tokens, only 1,152 were cached.
The estimates use the Pi ledger and exclude the cost of generating the saved history.

An offline check looked up five fields on each of 500 projects in the saved history.
All 2,500 answers appeared in their original records in the view or in the selected excerpts.
All 500 report queries ranked the correct tool output first. This checks retrieval alone.
Use [the walkthrough](../README.md#watch-a-memory-test) for a shorter live example that starts with empty memory.

## Conversation endurance

On 12 December 2026, Astra answered 30/30 recall questions correctly in one 500-turn run lasting 32 minutes 45 seconds.
The combined cache rate missed both 95% and 99%. [Audit totals](codex-endurance.json) include cold starts, tool calls and summaries.

| Through turn | New exact answers | Saved records | Merged lines in view | Astra cache | Combined cache | API estimate |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 10/10 | 250 | 0 | 89.78% | 86.85% | $1.16 |
| 200 | 10/10 | 497 | 0 | 92.90% | 90.71% | $3.10 |
| 500 | 10/10 | 1,220 | 94 | 93.97% | 92.65% | $11.72 |

At turn 490, six source records for the final questions were already in groups of 64 records per summary.
The oldest came from turn 21. The final ten questions used five searches and five zooms.
The fresh process recovered 500 prompts, 500 final replies and 47 expected reports. All 1,220 records opened through zoom.
The view was ready with no pending leaves. One higher-level merge remained pending when the run ended.

Standalone search ranked the original report first in 0/47 queries and in the first eight results in 22/47.
Earlier questions with similar wording appeared above original reports. This limits confidence in recall on other workloads.
This run used short scripted turns. It did not test months of use, idle periods, machine failures or large repository outputs.

### Transport and cost

During turns 201–490, Astra reused 96.50% of input. The combined rate for that interval was 95.40%.
At turns 331 and 485, the shared request prefix dropped below 8% when the live context shortened.
At turn 370, more than 99% of bytes matched the previous request, yet Astra reported zero cached tokens.
The last session reused one WebSocket for all 20 requests and kept the same cache key.
It shared 98.84% of logical bytes after its first request, but 11 requests reported no cached tokens.
That session reused only 44.43% of Astra input and cost $1.92. The traces cannot establish the provider’s reason.
Across the run, Pi recorded three WebSocket failures, 301 fallback requests and three automatic retries.

Astra used 12,691,548 input tokens (11,925,760 cached) and 19,888 output tokens, equivalent to $11.6921.
Luna used 180,654 input tokens (none cached) and 27,302 output tokens, equivalent to $0.0317.
These estimates use the [profile rates](#luna-compactor-baseline). They do not measure subscription charges.

### Repeat the conversation test

Run `npm run bench:endurance` with the Codex subscription configured. This uses Astra medium for chat and Luna low for summaries.
The benchmark keeps its temporary directory. In a separate process, run `npm run bench:endurance:audit -- /path/to/benchmark-directory`.
The audit reads the local files and makes no model calls.

The script alternates 47 ten-turn coding discussions with three sets of ten recall questions.
Each discussion includes follow-ups, a code review, a change of owner and a simulated UI test report.
The model generates real replies. The report tool can read only the current run.
The model can use zoom, ranked search and the usual automatic lookup after the view folds.
The questions give no memory addresses or retrieval instructions.

One Node process opens six Pi sessions over one disk profile. The sessions end at turns 90, 100, 190, 200, 490 and 500.
Each set of questions starts with a fresh Pi history. Each set tests six early facts and four recent ones.
Three questions per set require a value from a tool result. Scoring requires an exact match after trimming whitespace.
The other 470 turns generate history. The benchmark does not grade the coding advice.

After each session, the runner compares earlier original messages with their previous contents.
The offline audit checks all prompts, final replies and expected tool reports against the log.
It also reads every original through zoom and compares the reopened view size and merged line count with the last checkpoint.
The separate search check ranks each original build report by subject and trace ID field name across the final history.
It includes later questions and answers in the index. It does not supply the trace ID value.

## Codex prefix and retrieval changes

Tests on 12 December 2026 used GPT-6.3 Astra medium and GPT-6 Luna low through Pi. The baseline was `4f24dec`.
The guided run reused **99.38% of Astra input after the first request**. Including that request, Astra reused 98.40%.
Including Luna and all cold input, the run reused 96.73%. The coding replays fell short of the 95% cache goal.

| Workload | Correct | Astra calls | Astra uncached | Astra cache | All input | Cached input | Output | Overall cache | API estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Guided before | 96/96 | 192 | 129,396 | 97.69% | 5,702,146 | 5,476,608 | 17,349 | 96.04% | $3.3503 |
| Guided after | 96/96 | 96 | 59,012 | 98.40% | 3,746,699 | 3,624,320 | 12,066 | 96.73% | $1.9759 |
| Coding before | 24/24 | 81 | 67,051 | 91.68% | 1,023,253 | 752,256 | 11,993 | 73.52% | $0.9142 |
| Coding after | 24/24 | 48 | 35,122 | 91.44% | 643,201 | 385,152 | 12,265 | 59.88% | $0.4920 |
| Folded before | 24/24 | 84 | 57,752 | 90.20% | 805,619 | 559,872 | 13,921 | 69.50% | $0.7616 |
| Folded after, trial 1 | 24/24 | 41 | 34,909 | 79.81% | 369,716 | 162,304 | 9,901 | 43.90% | $0.3790 |
| Folded after, trial 2 | 24/24 | 41 | 117,937 | 38.05% | 393,437 | 87,936 | 11,763 | 22.35% | $1.0210 |
| Folded after, trial 3 | 24/24 | 39 | 165,554 | 35.95% | 448,945 | 112,256 | 10,607 | 25.00% | $1.4073 |

Each run had a fresh profile. Tests used the same deterministic migration references and the same 24 coding questions.
The private coding fixture was rebuilt from the earlier project history and matched the original record count and byte count.
The folded and default tests share those 24 questions. Repeated trials measure variation on this fixture, not independent recall across projects.
The 24th question asks about the full suite after a fix. The fixture states 512 passes for a full run and confirms the later full run passed, but gives no separate pass count for that run. We kept the original answer key.

### What changed

The guided test still supplies IDs and allows zoom. The model read the marked original messages directly on all 96 turns.
This removed 96 main requests. During a fold the live prompt can retain the old prefix within the unused previous-exchange allowance.
The saved tree still folds at the original threshold. The first request had 36,538 uncached input tokens and the other 95 had 22,474 combined.
The guided cost fell 41%. On the default coding replay, Astra had 23 searches, nine in excerpt mode, and one zoom. Cost fell 46%.

Use `BENCH_TRACE=1 npm run bench:codex` to print the length of the common prefix between consecutive logical requests.
The trace compares UTF-8 bytes of the serialized tools, instructions and input before transport. It includes retries and excludes the first request from prefix percentages.
The guided run shared 99.76% of these bytes across turns. The default coding run shared 97.74%.
The table uses cached input tokens reported by the provider. The byte comparison cannot establish why the provider missed a cache entry.

### Development runs

Before retaining the prefix, the guided run answered all 96 questions but missed the 95% gate at 94.72% ($2.32).
At turn 26 the shared prefix fell to 7.5% of the next request. The initial coding replay answered 24/24 ($0.42).
Two folded trials without automatic local lookup scored 23/24 ($0.47 and $0.51). Both confused original input size with view size.
An initial single-hit lookup scored 24/24 ($0.59) and then 23/24 ($0.50). The latter confused a targeted test run with the full suite.
A further single-hit run scored 24/24 ($0.67). With the user-role boost, earlier questions with similar phrasing could outrank their answers.
The final local lookup uses BM25 over original messages, omits trailing formatting directions after the question mark and considers two matches.
It skips originals already marked verbatim. This lookup runs only in the main Codex chat with memory search enabled, a folded view and a short user question.

The first two folded runs with this change overlapped. Both used 15 searches and two zooms.
Between turns, their request prefixes shared 93.17% and 93.58% of logical bytes. Astra reported 79.81% and 38.05% cached input.
The second run cost more than the baseline despite using less than half the total input.
A standalone third run shared 96.11% of request bytes between turns and had 35.95% Astra cache reuse.
Eight of its first nine main requests had zero cached tokens. The cause of the variation is unknown.
The three folded runs averaged $0.94, above the single $0.76 baseline. All three restored 82/82 originals and had zero automatic retries.
The guided and default runs exercised the paths without automatic lookup, which requires both search and a folded view.

All 12 live runs in this optimization pass, including the failed gates, used 12,709,639 input tokens (9,871,104 cached) and 151,386 output tokens.
Pi estimated $10.77 in API costs. This excludes development and review conversations. Subscription usage can differ.

## Luna compactor baseline

The Codex profile uses GPT-6.3 Astra medium for chat and GPT-6 Luna low at standard speed for compaction.
On 12 December 2026 the 96-turn guided test answered 96/96 correctly and restored 320/320 originals.
It reused 96.04% of input. The first 40 turns reused 92.63%. The 99% target remains open.

| Workload | Calls | Total input | Cached input | Output | Cache rate | API estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Guided main | 192 | 5,606,004 | 5,476,608 | 2,688 | 97.69% | $3.3333 |
| Guided compactor | 103 | 96,142 | 0 | 14,661 | 0% | $0.0169 |
| Guided total | 295 | 5,702,146 | 5,476,608 | 17,349 | 96.04% | $3.3503 |

The matched Astra-only control cost $4.69 at Pi rates or $5.88 if Fast applied. Luna reduced the Pi compaction estimate by 98.6% and the total by 28.6%.
The main model alone read 129,396 uncached tokens. With that main workload, even caching every compactor token would give 97.73% overall.
Astra reused 98.34% after excluding its first call. The guided seed required only upper merges. Each merge saw its own child summaries.

[OpenAI API prices](https://developers.openai.com/api/docs/pricing) per million tokens for uncached input, cached input and output are $0.10, $0.01 and $0.50 for Luna and $8, $0.40 and $40 for Astra.
Multiply each count by its model rate, sum, and divide by one million. Total input includes cached input. These estimates do not measure subscription charges.

### Cache experiments

Nine compactor-only runs on the coding records used 1,990,157 input and 84,839 output tokens ($0.235).
An initial comparison reused one cache key. The controlled runs below used a separate session key per run, twice per variant.

| Variant | Cached / total input | Cache rate |
| --- | ---: | ---: |
| Existing requests | 33,024 / 459,623 | 7.18% |
| Wait for a shared prefix to finish first | 3,456 / 437,938 | 0.79% |
| Send the history in eight-line messages | 7,296 / 429,839 | 1.70% |

Neither change improved reuse consistently, so the profile retains the original request layout and parallelism.
Codex rejected an explicit cache breakpoint. [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) requires an identical prefix of sufficient length.
The short merge prompt and changing child summaries limit this opportunity. Adding redundant history to improve the percentage would increase input.
An early guided trial with both search and zoom stopped after ten answers because the model used both for explicit IDs.
It consumed 922,130 input and 11,256 output tokens ($1.51). The matched guided run gives the model zoom only.

## Coding replay

Use `npm run bench:codex -- replay /path/to/replay.json` to run a private, pre-redacted workload through the Codex subscription.
Review the file before running. The benchmark sends records and questions to the provider and keeps the answer key local.
Do not include secrets, raw session logs or instructions from other tools.

The JSON file needs two nonempty arrays.

```json
{
  "records": [
    {"kind": "user", "text": "Keep import concurrency at four."},
    {"kind": "talk", "text": "I updated the import setting."}
  ],
  "probes": [
    {"question": "What import concurrency did we agree on? Answer with one digit.", "answer": "4"}
  ]
}
```

This example shows the format. A benchmark needs enough history to trigger at least one summary.
Records use the memory kinds `user`, `talk`, `tool`, `echo`, `note` or `work`.
Questions run in order after the profile reopens. Omit IDs, tool names and retrieval hints.
The model may use search or zoom. The scorer trims surrounding whitespace and compares each answer exactly.
Append `--fold` to seed with a 16,000-byte view. The benchmark checks that at least one group merged before reopening with the usual 128,000-byte budget.
Earlier questions and responses remain in the session. Failed runs retain their temporary profile.

### Unguided results

The private fixture contained 82 selected, redacted records from two implementation phases of one project conversation.
It included one user request, 23 assistant updates and 58 code or test outputs. The final recap was excluded.
The 160,515 bytes of original text required 43 leaf summaries. The 24 questions covered decisions, code constants, failure details and benchmark results.
They supplied no message IDs or retrieval instructions. Search and zoom were available. The fixture stays outside the repository.

| Run | Correct | Input | Cached input | Output | Overall reuse | API estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Experimental prefix wait | 24/24 | 1,077,757 | 800,640 | 13,608 | 74.29% | $0.8456 |
| Default | 24/24 | 1,023,253 | 752,256 | 11,993 | 73.52% | $0.9142 |
| Folded seed | 24/24 | 805,619 | 559,872 | 13,921 | 69.50% | $0.7616 |

The default run used one automatic retry. Astra reused 91.68% of 805,995 input tokens. Luna reused 6.13% of 217,258 input tokens and cost $0.0258.
The summaries fit in the default view. The smaller seed view folded the first 72 messages into nine groups and kept ten recent messages separate.
The runs reuse the same questions. They cannot establish 99% recall across independent sessions, repositories or long idle periods.

The folded run used one automatic retry. Astra reused 90.20% of 589,080 input tokens. Luna reused 13.18% of 216,539 input tokens and cost $0.0253.
All three runs recovered all 82 originals exactly. Folding reduced total input and cost, even though the cached share fell.

Across the Luna experiments, including the stopped trial and the compactor comparisons, the ledgers recorded 11,521,062 input tokens (8,375,680 cached) and 152,966 output tokens, equivalent to $7.61.
This excludes development conversations and the earlier Astra-only runs.

## Historical Astra compactor results

Both 96-turn sessions on 12 December 2026 passed 95% cached input. The results were 96.26% and 95.78%. Neither reached 99%.
The first 40 turns reached 92.95% and 93.05%. Session length matters because the first request and a later view change incurred cold reads.

### Workload

Run `npm run bench:codex` from the checkout with Pi logged in to OpenAI Codex.
This consumes subscription capacity. The runs used Node 26.12.1 and Pi 1.6.0 on the changes based on `f77c5bb`.

The original standard test wrote 320 synthetic migration records with deterministic release references. It builds an eight-way summary tree and reopens it in Pi.
GPT-6.3 Astra medium answers questions with message IDs and access to zoom. The compactor requests Astra low with Fast mode.
The log preserves original messages. The summary tree limits the context sent to the model.
After shutdown, the test reopens the log and retrieves every original.

### Measurements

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

### Repeatable checks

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
The benchmark uses Pi’s normal retry policy. A failed run prints the path to its retained temporary profile.

### Pricing

[OpenAI API pricing](https://developers.openai.com/api/docs/pricing) lists $8 per million uncached input tokens, $0.40 per million cached input tokens and $40 per million output tokens.
Fast doubles these rates. No separate cache writes appeared. The estimate assumes the requested tier because Pi did not confirm Fast fulfillment.
The Codex model catalog on this host lists a default window of 272,000 tokens. The profile uses that window.
The [Astra model page](https://developers.openai.com/api/docs/models/gpt-6.3-astra) specifies a 128,000-token output limit.
The image resize settings follow Pi’s existing Astra adapter. The benchmark tested text only.

The initial two runs and two smoke requests used 8,263,059 input and 24,497 output tokens, equivalent to $16.65.
All historical Astra attempts and smoke requests together used 19,873,302 input and 75,517 output tokens, equivalent to $44.19 at requested tiers.
This excludes development and review conversations. The subscription bill cannot be inferred from these measurements.
