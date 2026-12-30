# Performance

Measured 2026-12-30 after the owner reported the whole site slow and every write "very long".
Numbers come from `scripts/bench-layout.ts` and `tests/bench-admin.bun.ts` on SYNTHETIC data
(deterministic, no real person); the production log showed the same shape (~1900 people, ~1700
links, one family of ~900).

## 1. The layout froze the server (the cause of "every write is slow")

Every write touching the graph called `recalculatePositions()`, which ran the whole ForceAtlas2
layout **synchronously on the server's event loop**: about 10-11 s in production, during which NO
request was served - the writer's, and everyone else's. ForceAtlas2 as configured by
`inferSettings` is O(n^2) per iteration (`barnesHutOptimize: false`), 600 iterations for a family of
900, then `untangle`. A write to a family of three paid for the family of 900.

| 1910 people (synthetic)                    | before                       | after                                               |
| ------------------------------------------ | ---------------------------- | --------------------------------------------------- |
| a write, event loop blocked                | ~9-13 s                      | 0 ms (worker thread)                                |
| a burst of N writes                        | N full layouts               | the run in flight + ONE more                        |
| write touching a small family, layout cost | ~9-13 s (everything redrawn) | ~0.35 s (cache hit on the big family, packing only) |
| write touching the big family              | ~9-13 s                      | same CPU, but off the event loop                    |

How:

- `coalescer.ts`: single-flight, latest-wins. No timer: a request during a run joins the next run,
  which reads the graph when it STARTS. Tested in `coalescer.test.ts` and end to end in
  `tests/positions-job.bun.ts` (event loop keeps ticking, 11 requests -> 2 layouts, last write in).
- `positions-worker.ts` / `positions-runner.ts`: the layout runs on a Bun worker. In production the
  worker is `build/positions-worker.js`, emitted by the `build` script.
- `layoutGraph(..., cache)`: a family's drawing depends only on its own people and links, so it is
  cached by signature; the cache keeps only the families of the last run. Output is bit-identical to
  an uncached run (`positions.test.ts`), so no star moves.
- `positions.json` is written to a temp file and renamed: readers never see a half file. Readers
  serve the last complete file until the new one lands (the scatter fallback in the frontend covers a
  person not yet in it).

- Failure: a run that fails (layout error, worker lost by error, exit, OOM kill or an unreadable
  message) rejects, is logged at error, and every other request still gets its own run - the
  coalescer is never stuck. A lost worker is respawned by the next request. `positions.json` stays at
  the last good layout until the next successful run, which the next write triggers (the admin
  "recompute" button forces one).
- The cache signature is the family's people in discovery order plus ITS links in the order and
  direction fed to the graph, so a hit is provably the cold run's output (a reversed re-added link
  only costs a redraw).

**Decision (owner, 2026-12-30): the exact layout is kept.** Left, a product choice (reversible, NOT taken):** the O(n^2) repulsion makes the big family's own
redraw ~7 s of CPU (plus `untangle`). `barnesHutOptimize: true` would cut it by an order of
magnitude but it is an approximation: EVERY star would move once. Parked as a question for the owner.

## 2. The administration interface

| 20 000 people (synthetic) | before                                                                               | after                                                      |
| ------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| people list: server       | 27 ms, 2.4 MB                                                                        | 0.4 ms, 12 KiB per page of 100                             |
| deep page                 | -                                                                                    | 0.3 ms (keyset seek on `idx_people_name_order`, no OFFSET) |
| search, first page        | (client-side, whole table already shipped)                                           | ~27 ms (one walk to count matches), 13 KiB                 |
| dashboard counters        | downloaded the whole people list AND the whole relationships table to take `.length` | two COUNTs, `/api/admin/stats`                             |

The browser side, which the server numbers do not show: the old page rendered every row with a
`transition:fade` each and tested selection with `Array.includes` per row (O(n^2) on select-all). It
now renders one page, searches server-side (a newer keystroke aborts the previous request), keeps the
selection in a map that survives paging, and offers "load more".

The merge suggestions scan was already bounded and cached (`getMergeSuggestions`): untouched.
