# longtake-mcp

MCP server for [Longtake Studio](https://longtake.studio) — every major AI video model in one studio, paid from your balance or, cheaper, on **your own API key**. With this server an AI agent (Claude Code, Codex, Cursor, any MCP client) can set up a production, cast characters with a locked voice, shoot takes on Seedance 2.0 / 2.5 / 2.6, Gemini Omni or Kling 3.0 / 4.0, draft cheaply and finish in 1080p or 4K, and read back the cost of every render.

Renders launched by an agent are billed exactly like clicks in the studio: from your balance, or — on your own provider key (BytePlus, Google, Kling, OpenRouter, fal.ai) — by the provider at its list price, which is cheaper. Agent access itself adds nothing: a take costs the same as one launched in the studio.

**Teams.** On a team of [Longtake Business](https://longtake.studio/business) the agent works in the team's projects as you do: `studio_overview` lists your teams and marks their projects, `create_project` takes a `teamId`, and what is shot in a team's project is paid by the team, on its keys or from its balance, never by your account.

> Longtake is the name of the software. It is not the cinematography term "long take" — though that is where the name comes from: one take of one scene is the unit of work.

## What the agent gets — 18 tools

| Tool | What it does |
|---|---|
| `studio_overview` | Projects, episodes, scenes, characters and assets — the whole studio at a glance, with the projects of your teams |
| `create_project` · `create_folder` · `create_scene` | The production structure: project → episode → scene. With `teamId` the project is the team's |
| `create_character` | Cast a character with a portrait and a locked voice sample; `grain` sets the anti-moderation noise on the portrait |
| `generate_mocap` | A four-view character sheet (Seedream / Nano Banana Pro) |
| `upload_asset` | Images, audio and video clips for the project's References |
| `noise_faces` | Noise the faces on a picture in References — a location, a crowd, a wall of photos — so they reach the video models with grain on them |
| `estimate_cost` | The price of a take before it is shot, for whoever pays — your balance, your own key or the team — beside the provider's list price |
| `generate_video` | Shoot a take; `@names` in the prompt resolve to characters and assets; `draft: true` shoots a Seedance 2.5 draft |
| `finish_draft` | Finish a Seedance 2.5 draft in 1080p or 4K — the same take, rendered sharper |
| `take_status` · `scene_takes` | Status, file, token spend, what a take was shot as and, in a team's project, who shot it |
| `cancel_take` | Delete a take (a queued BytePlus render is cancelled at the provider) |
| `check_film` · `film_status` | Send a film made of code — the folder with its page — and have it checked for free: what is wrong with it, a dozen of its moments in one picture and the price of the render |
| `render_film` | Render the checked film on the studio's graphics cards: it becomes a take, paid from your balance at the price the check named |
| `film_notes` | Read the notes you left on a finished film, each at its second; a corrected version renders only the changed scenes again |

**Films made of code (Kodama, beta).** The agent writes an animation as a web page — Canvas 2D, SVG, CSS, Three.js, PixiJS — and the studio draws it frame by frame into a finished video, up to 4K, with an HDR file beside it if you ask. The guide is at [longtake.studio/guides/three-js-animation](https://longtake.studio/guides/three-js-animation).

## Setup

1. **Issue a token.** In the studio: account menu → **API keys** → **Agent access — MCP** → create. It is shown once and can be revoked alone.
2. **Register it with your agent.** The package is on npm as [`longtake-mcp`](https://www.npmjs.com/package/longtake-mcp), so `npx` fetches it — nothing to clone. For Claude Code:

   ```bash
   claude mcp add longtake \
     -e STUDIO_URL=https://longtake.studio \
     -e STUDIO_TOKEN=cf_your_token \
     -- npx -y longtake-mcp
   ```

   Any other MCP client takes the same command and the same two environment variables. As JSON (Cursor, Codex, Claude Desktop):

   ```json
   {
     "mcpServers": {
       "longtake": {
         "command": "npx",
         "args": ["-y", "longtake-mcp"],
         "env": { "STUDIO_URL": "https://longtake.studio", "STUDIO_TOKEN": "cf_your_token" }
       }
     }
   }
   ```

   Prefer a checkout? `git clone https://github.com/svatrous/longtake-mcp.git && cd longtake-mcp && npm install`, then point the command at `node mcp-server.js`.

The full guide, with what the token can and cannot do, is at [longtake.studio/mcp](https://longtake.studio/mcp). Prompt-writing skills for the same agent (Seedance 2.0, Seedance 2.5, Gemini Omni, character sheets) are at [longtake.studio/skills](https://longtake.studio/skills).

## Safety

The token acts as your account for the work: it shoots takes on your balance or your provider keys — in a team's project, on the team's — inside your rate limits. It cannot read or change those keys, issue or revoke tokens, or touch billing — those routes turn an agent token away. Everything else you can do it can do too, including deleting a project, so keep it out of shared configs and revoke it in the same dialog if it leaks.

**Local files.** Three tools read a file from this machine: `upload_asset`; `create_character`, when given a portrait or a voice sample by path; and `generate_mocap`, for its reference photos. They take only media — jpg, png, webp, gif, mp3, wav, m4a, ogg, mp4, mov — and only a regular file whose first bytes really are that format, up to 89 MB. A directory, a device, a pipe or a text file renamed to `.png` is refused before anything is read or sent. `check_film` sends a folder instead: the page you name and the kinds of files a web page is made of, never hidden files, `node_modules`, links or files that call themselves a secret, never your home folder or one above it; the answer lists what stayed behind. What does go goes to your studio (`STUDIO_URL`), into the account the token belongs to, and nowhere else. One tool also writes: when a sheet `generate_mocap` has already paid for cannot be stored in the studio, it is saved to a new folder in this machine's temp directory (`longtake-mockup-…`), readable by you alone, and the answer gives its path.

**HTTPS only.** The token travels over `https://`, or over plain `http://` to a studio on this machine (`localhost`, `127.0.0.1`, `[::1]`). Any other `http://` address is refused before a request is made.

## License

MIT. This file is a copy of the studio's own `mcp-server.js`; the studio also serves it as [longtake.studio/mcp-server.cjs](https://longtake.studio/mcp-server.cjs).
