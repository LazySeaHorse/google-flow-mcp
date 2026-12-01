---
name: gflow
description: Generate and edit images (and videos) in Google Flow through the gflow MCP server, cheaply in tokens. Use when asked to make images, variations, characters or edits with Google Flow / Nano Banana / Veo.
---

# Google Flow via the `gflow` MCP server

The server drives the user's own logged-in Chrome. The user can watch the Flow tab, so **do not look at the
screen or at images unless asked** — tools return short text and file paths.

## One-time setup (the user)

```
gflow auth login      # sign in once in the Chrome window that opens
gflow doctor
claude mcp add gflow -e GFLOW_HOME="$HOME/.gflow-home" -- gflow mcp
```

Use the same `GFLOW_HOME` for `auth login` and the server.

## Workflow (typically 3–4 calls)

1. `project(set="<id or part of name>")` — pick the Flow project. Never created implicitly.
2. `settings()` — one line of Flow's live selection plus the valid **models / ratios** and the credit cost.
   Set defaults once with a terse, order-free string, e.g. `settings(set="image pro 1:1")`,
   `settings(set="video veo fast")`, `settings(set="reset")`. Unknown or ambiguous names are rejected with the real options.
3. `generate_image(prompt=[...])` — a list queues one job per prompt (max 12) with the same settings. Returns `j1,j2,j3`.
4. `get_job(job="j1,j2,j3", wait=55)` — blocks up to 55 s for all of them; call again until done.
   Each result is `alias  type  WxH  path`: the size shows the real aspect ratio, so check it instead of viewing the image.
   No `job` = the latest 6 jobs.

Then use **aliases** (one bland word, e.g. `ledger`) to refer to results:
`edit_media(media="ledger", prompt="make it night")`, `extend_scene`, `view_media`, `download`, `list`.
`download(media=[alias,...])` saves images that have no local file (made by hand in Flow, or missed by a job);
`upscale="2k"` also saves `<alias>-2k`.

## Token rules

- Pass aliases only in `media` parameters, **never inside a prompt** (Flow would draw the word). The guard blocks it; `force` overrides.
- Default to text. Look at pixels only when the user asks or you must verify:
  `view_media(media=[alias,...], max_dim=512)` returns **one contact sheet for up to 12 images**. Prefer one batched view over many single ones.
  `screenshot` is for debugging a stuck run.
- One image per prompt (`x1`) is the default. Use `x2`+ only when the user asks for more. `queued (image, x1 each)` confirms the count; the `flow:` line in `settings` is Flow's own screen state, not what jobs use.
- Prompts keep their line breaks, so one instruction per line is fine. Long prompts (thousands of characters) are fine too.
- Every image goes into the user's Flow project and stays there. Do not re-run an unchanged prompt hoping for a different result: look at one image first (`view_media`), change the prompt, then run again. Upload a local file once (`upload`) and use its alias; a file path in `refs` is reused only while the server runs.
- Video costs credits (a 3 s Omni clip is about 9). Queue a few clips at a time, not a long batch: a job runs for as long as Flow takes, and `cancel` only stops jobs that have not started.
- Prefer defaults via `settings` over repeating `model`/`ratio`/`outputs` on every call. Explicit arguments win.
- `list(kind="media")` is cached and paginated; `refresh=true` rescans Flow (slow). `list(kind="characters")` and
  `scenes` use the browser, so they return `QUEUE_BUSY` while a job runs; wait for the jobs first.
- Downloads are 1K by default; `upscale="2k"` gives 2752×1536 for 16:9. 4K needs a paid plan.

## Slow connections

The server measures how long Flow takes to load and waits longer for its UI when that is slow (it logs
`slow connection ... waiting Nx longer`). Set `GFLOW_PATIENCE=3` (1 to 6) to force it. Jobs wait for results
for 15 minutes (images) or 30 (video) either way.

## Cost and safety

- Images are cheap (the popover shows `0 credits` on free tiers). **Video costs credits** (`settings(set="video")` shows
  the price, ~10 per clip at x1). Ask before queuing video or `x3`/`x4` outputs on video.
- Video clip length is fixed by the model; `duration` only applies if `settings` lists choices.
- Jobs run strictly one at a time with a pause between them (`GFLOW_JOB_GAP_MS`, default 6 s).
- `RATE_LIMITED`, `LOGIN_REQUIRED`, `UI_CONTRACT` or no credits **halt the queue**. Tell the user, do not retry in a loop;
  after they fix it call `resume_queue` and resubmit skipped jobs.
- A bad prompt (`GENERATION_BLOCKED`) fails only that job.
- Every job starts from a fresh page, so references from an earlier job never leak into the next one.
- `STALE_RESULT` means Flow handed back an image we already had: the job's own image was not captured. Run it again.
- 4K is not on the Pro plan; asking for it saves 2K and the job result says so.

## Reference images (ingredients)

`generate_image(prompt="…", refs=["lookup","noun","manner"])` attaches existing project images (aliases) as
references, by dragging their tiles onto the prompt bar, then generates a new image from them plus the prompt.
`refs` also takes **local file paths** (png/jpg/webp): they are uploaded first, once per call. To upload without
generating, use `upload(files=[…])`; it returns an alias per file for `refs`, `edit_media` and `view_media`.
Refer to them in the prompt by what they show ("the robot", "the lantern"), not by alias. An original that was
edited is hidden behind its newer version; use the newer alias.

## Characters

`create_character(name, prompt, ...)`, then `generate_image(prompt=..., characters=["Name"])`.
A missing character name fails fast and lists what exists.
