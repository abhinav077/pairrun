# AI coding agents (MCP)

`pairrun mcp` is an [MCP](https://modelcontextprotocol.io) server: an AI coding agent such as Claude Code, Cursor or Codex can run pairrun on the change it just made, read the result, and fix what pairrun found before anyone opens a PR.

## Setting it up

The agent's client starts the server in your repository. With Claude Code:

```bash
claude mcp add pairrun -- npx -y pairrun mcp
```

Other clients take the same command in their MCP settings, usually as JSON:

```json
{
  "mcpServers": {
    "pairrun": { "command": "npx", "args": ["-y", "pairrun", "mcp"] }
  }
}
```

It needs what a local `pairrun compare` needs: Node 22.18+, Chrome (Playwright's), Docker when the app or its database runs in Compose, and a `pairrun.yml` (`npx pairrun init` writes one).

## The tools

| Tool                  | What it runs                                       | Time                                         |
| --------------------- | -------------------------------------------------- | -------------------------------------------- |
| `pairrun_quick`       | `pairrun compare --quick`: counts only             | a few minutes                                |
| `pairrun_compare`     | `pairrun compare`: timing verdicts, memory, causes | 10 to 30 minutes                             |
| `pairrun_doctor`      | `pairrun doctor`: the setup, then a trial run      | a few minutes (seconds with `run: false`)    |
| `pairrun_last_result` | nothing: reads the last saved result in `.pairrun` | at once                                      |

Compare and quick take `base` (usually `main`) and `pr` (default `HEAD`), or `base_url`, `pr_url` and `flow` for two running copies of the app. **pairrun compares commits**: the agent has to commit its change first, since uncommitted edits aren't measured.

Each result is pairrun's comment as Markdown, the same one a PR gets, plus `structuredContent` the agent can act on:

```json
{
  "exitCode": 1,
  "outcome": "regression",
  "problems": [
    {
      "id": "lcp-3fa2c1",
      "kind": "lcp",
      "verdict": "regression",
      "text": "LCP regression in \"home page\": +302 ms (+1,078%)",
      "cause": "src/app/page.tsx:10"
    }
  ],
  "resultFile": ".pairrun/result.json"
}
```

## Long runs

- **Progress.** pairrun's log lines go to the client as progress messages (at most two a second), so a client that shows progress shows what pairrun is doing, and one that resets its timeout on progress keeps waiting.
- **Timeouts.** Some clients stop a tool call after a few minutes. Raise the client's tool timeout (Claude Code: the `MCP_TOOL_TIMEOUT` environment variable, in milliseconds), or use `pairrun_quick`, and `pairrun_last_result` to read a result afterwards.
- **Cancelling.** When the client cancels a call, pairrun stops the way Ctrl-C stops it: the apps, containers and checkouts are cleaned up.
- **One at a time.** A second call while one runs gets an error saying what is running: two comparisons on one machine would slow each other down and share ports.

## What it can and can't do

The server only runs pairrun's own command line, in the folder the client started it in, with the arguments each tool's schema allows: refs, paths and hosts can't start with `-` or hold spaces, and URLs must be `http` or `https`. It runs your app's build and start commands, as `pairrun compare` does, so start it only in a repository whose `pairrun.yml` you trust.
