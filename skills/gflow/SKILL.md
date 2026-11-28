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
   Set defaults once with a terse, order-free string, e.g. `settings(set="image pro 1:1 x2")`,
   `settings(set="video veo fast")`, `settings(set="reset")`. Unknown or ambiguous names are rejected with the real options.
3. `generate_image(prompt=[...])` — a list queues one job per prompt (max 12) with the same settings. Returns `j1,j2,j3`.
4. `get_job(job="j1,j2,j3", wait=55)` — blocks up to 55 s for all of them; call again until done.
   Each result is `alias  type  path`. No `job` = every job.

Then use **aliases** (one bland word, e.g. `ledger`) to refer to results:
`edit_media(media="ledger", prompt="make it night")`, `extend_scene`, `view_media`, `list`.

## Token rules

- Pass aliases only in `media` parameters, **never inside a prompt** (Flow would draw the word). The guard blocks it; `force` overrides.
- Default to text. Look at pixels only when the user asks or you must verify:
  `view_media(media=[alias,...], max_dim=512)` returns **one contact sheet for up to 12 images**. Prefer one batched view over many single ones.
  `screenshot` is for debugging a stuck run.
- Prefer defaults via `settings` over repeating `model`/`ratio`/`outputs` on every call. Explicit arguments win.
- `list(kind="media")` is cached and paginated; `refresh=true` rescans Flow (slow).
- Downloads are 1K by default; `upscale="2k"` gives 2752×1536 for 16:9. 4K needs a paid plan.

## Cost and safety

- Images are cheap (the popover shows `0 credits` on free tiers). **Video costs credits** (`settings(set="video")` shows
  the price, ~10 per clip at x1). Ask before queuing video or `x3`/`x4` outputs on video.
- Video clip length is fixed by the model; `duration` only applies if `settings` lists choices.
- Jobs run strictly one at a time with a pause between them (`GFLOW_JOB_GAP_MS`, default 6 s).
- `RATE_LIMITED`, `LOGIN_REQUIRED`, `UI_CONTRACT` or no credits **halt the queue**. Tell the user, do not retry in a loop;
  after they fix it call `resume_queue` and resubmit skipped jobs.
- A bad prompt (`GENERATION_BLOCKED`) fails only that job.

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
