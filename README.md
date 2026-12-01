# google-flow-mcp

This tool lets an AI agent make images in [Google Flow](https://flow.google.com).
It is an MCP server. It uses your own Chrome browser and your own Google account.

The agent sends short commands. The tool returns short text and file paths.
The agent does not look at the screen. It looks at an image only when you ask for it.

## What the tool can do

- Make one image, or many images in one command.
- Change settings with one short text, for example `image pro 1:1`.
- Use existing images, local files, or saved characters as references.
- Upload local images to a Flow project.
- Edit an image.
- Make and reuse characters.
- Download images at 1K or 2K size.
- Show many images as one contact sheet.

## How it works

1. You sign in to Google one time in a normal Chrome window.
2. The tool opens the same Chrome profile and connects to it.
3. The tool does what a person does in Flow: it types, clicks, and drags.
4. The agent sends commands over MCP.
5. Each command starts a job. Jobs run one at a time, with a pause between them.
6. The tool saves each image in a folder and gives it a short name (an alias), for example `ledger`.
7. The agent uses the alias in later commands.

The tool does not use a private API. It does not bypass the login.

## Install

You need Node.js 20 or newer, Google Chrome, and a Google account that can use Flow.

```bash
git clone https://github.com/LazySeaHorse/google-flow-mcp.git
cd google-flow-mcp
npm install
npm run build
npm install -g .
```

Use the same `GFLOW_HOME` folder for sign-in and for the server.
The browser profile is in this folder.

```bash
export GFLOW_HOME="$HOME/.gflow-home"
gflow auth login
gflow doctor
```

`gflow auth login` opens Chrome. Sign in to Google in that window. Then run `gflow doctor`.

Add the server to Claude Code:

```bash
claude mcp add gflow --scope user -e GFLOW_HOME="$HOME/.gflow-home" -e GFLOW_OUT_DIR="$HOME/gflow-output" -- gflow mcp
```

Add the skill, which tells the agent how to use the tools:

```bash
mkdir -p ~/.claude/skills && cp -r skills/gflow ~/.claude/skills/gflow
```

Start a new chat after you do this. A chat that is already open does not see new tools.

## Tools

| Tool | Use |
| --- | --- |
| `project` | Show the active project, or switch to another one. |
| `settings` | Show or set model, ratio, and count. Shows what Flow offers now. |
| `generate_image` | Make images. A list of prompts makes one job for each prompt. |
| `edit_media` | Change an existing image with a prompt. |
| `upload` | Upload local png, jpg, or webp files. Returns an alias for each file. |
| `download` | Save project images to local files, for example images made by hand in Flow. |
| `create_character` | Make a character that you can use again. |
| `generate_video` | Make a video from a prompt. Tested with text only on Omni. Start and end frames are not tested. |
| `extend_scene` | Make a longer video. Not tested on the current Flow. |
| `get_job` | Get the status of one job, many jobs, or all jobs. Can wait up to 55 seconds. |
| `cancel` | Cancel queued jobs that have not started. A running job cannot be stopped. |
| `resume_queue` | Start the queue again after it stops. |
| `list` | List media, characters, or scenes in the project. |
| `view_media` | Show images. Many images become one contact sheet. |
| `screenshot` | Show the Flow tab. Use it to find a problem. |

The tools that show pictures use many tokens. Turn them off with `GFLOW_VISUAL_TOOLS=0`.

## Example

```text
project(set="Playground")
settings(set="image pro 1:1")
generate_image(prompt=["a red kite", "a blue kite"])
get_job(wait=55)
generate_image(prompt="both kites in one sky", refs=["ledger", "tenor"])
```

The `settings` text uses words in any order: a mode (`image` or `video`), model words,
a ratio (`16:9`), a count (`x2`), a thinking level (`low`, `medium`, `high`),
a resolution (`720p`), a length (`5s`), or `reset`.
Thinking level, resolution and length depend on your plan and on the model. `settings` shows what is available.
The tool checks the words against the list that Flow shows. If a word is wrong, it shows the real choices.

## Safe use

- The tool cannot make a new project. Make the project in Flow, then select it with `project`.
- If you are signed in to more than one Google account, pass the project id. The tool finds the account that owns it (Flow uses `/u/1/...` for the second account). Use `project(set="...", account=1)` to choose the account yourself.
- Flow shows the credit cost in `settings`. Images showed 0 credits on the test account. Video costs credits. Ask before you make video.
- Flow can refuse jobs that come too fast. It shows "unusual activity" and does not charge you.
  The queue stops. Wait a few minutes, then use `resume_queue`.
- The tool waits 6 seconds between jobs. Change this with `GFLOW_JOB_GAP_MS`.
- On a slow connection the tool waits longer for Flow's page. It measures the page load time to decide. Set `GFLOW_PATIENCE` to choose the factor yourself.
- 4K download needs a higher plan than Pro. If you ask for 4K, the tool saves 2K and says so in the job result. 1K and 2K work.
- Flow changes its page often. If a step fails with `UI_CONTRACT`, report the error.
- This tool is not made by Google. Follow the Google terms of use.

## Settings

| Variable | Meaning |
| --- | --- |
| `GFLOW_HOME` | Folder for the browser profile and the tool state. |
| `GFLOW_OUT_DIR` | Folder for the images. Default: `./gflow-output`. |
| `GFLOW_CHROME_PATH` | Path to Chrome, if the tool does not find it. |
| `GFLOW_JOB_GAP_MS` | Pause between jobs in milliseconds. Default: `6000`. |
| `GFLOW_PATIENCE` | How long to wait for Flow's page, from 1 to 6. Default: measured from the page load time. |
| `GFLOW_VISUAL_TOOLS` | Set to `0` to turn off `view_media` and `screenshot`. |

## Command line

The original `gflow` command line still works. Run `gflow --help` to see the commands.

## Development

```bash
npm install
npm run build
npm run lint
npm test
```

## Credit and license

This project is a fork of [gflow-cli](https://github.com/swissmarley/gflow-cli) by swissmarley.
The browser automation and the command line come from that project.
MIT license. See [LICENSE](LICENSE).
