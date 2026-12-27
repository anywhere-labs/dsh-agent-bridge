# Agents Anywhere Agent Bridge for DSH

[中文说明](README.zh.md)

Connect applications, scripts and automation tools to DeepSeek Harness (DSH) sessions, models and tools through both the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) and the native [Anywhere Agent Protocol](https://github.com/anywhere-labs/anywhere-agent-protocol) (AAP v0.1).

This is a DSH plugin, published as the npm package `@agents-anywhere/dsh-agent-bridge`. It runs inside the DSH process and shares its sessions with DSH Desktop: a conversation started in an external client appears in the DSH Desktop sidebar, and an existing DSH conversation can continue from a client. It reuses DSH's runtime and configuration, needs no separate profile, and needs no Agents Anywhere sign-in. When DSH Desktop is not running, the launcher can start it automatically.

There are two ways to connect:

- **Local MeshCall Router (default, for Agents Anywhere Connector & programmatic clients)**: the plugin starts an embedded `meshcall-router` on `127.0.0.1` (`routerPort: 0` ephemeral by default, configurable via `routerPort` or `DSH_AGENT_BRIDGE_PORT`) with a `0600` dual API-key auth file (no anonymous access), mounts `aap.v1.Agents`, `aap.v1.Sessions`, and `aa.dsh.bridge.v1.Acp` under the instance's UUID `instance_id`, and publishes a `0600` discovery record at `~/.agents-anywhere/dsh-agent-bridge/endpoints/<instance_id>.json`. Any MeshCall client (including AA Connector) can connect directly with `Mesh.connect(new Router(record.router_url), { token: record.token })`, or use `@agents-anywhere/dsh-agent-bridge/client`. See [Connecting from other programs](#connecting-from-other-programs).
- **ACP / AAP v0.1 over stdio (auto-detected by default)**: an ACP or AAP application/script runs the generated launcher (`dsh-agent-bridge`) without extra flags; it inspects the first frame (`--protocol auto`, default) to speak either ACP JSON-RPC or multiplexed AAP v0.1 NDJSON, and also accepts explicit `--protocol acp` or `--protocol aap`.

## AA workbench preview

Enable this plugin and wait for the Connector to be ready. Expand the sidebar and click the two arrows next to the wordmark to switch between DSH and Agents Anywhere. Both workspaces retain their drafts. In a narrow window, open AA’s navigation drawer and click the arrows to return to DSH.

At desktop widths the sidebar keeps DSH’s layout, background material and width. The New Session button and navigation rows open their corresponding AA pages. AA renders the device, project and session lists, account controls and main content. Creating sessions, sending messages and managing devices in AA are live actions.

The package includes the AA Alpha Cordis workbench. It uses the plugin’s managed or attached Connector and its existing account. If signed out, use the AA sign-in dialog. For an externally owned Connector, account and connectivity changes may require the owning app. For self-hosted deployments, use the same hostname for the public MeshCall Router and the control service. HTTPS deployments require WSS.

The workbench requires the DSH `sidebar.brand.name`, `sidebar.session.action`, `sidebar.panellist` and `shell.overlay` slots and the `webServer` and `connection` services. Tested in DSH Desktop Beta. No host changes, extra plugin or separate AA Alpha installation are required. Native keychain support, app updates and CLI installation are outside this preview. AA uses browser trust and keeps temporary secrets in memory. Encrypted devices may require pairing again after a restart.

## What it does

These capabilities are exposed through ACP. How tool cards, forms, plans and menus are displayed and used depends on the client implementation.

- Start a DSH session, or open an existing one with its history. One session can be used from DSH Desktop, Agents Anywhere and several clients at once; a message sent from any of them appears live in all the others.
- Receive streaming replies and reasoning, and tool call updates with file diffs, command output and exit codes, and file locations. Clients can use these to display tool cards.
- Choose the model, the reasoning effort and the permission preset. A new session can pick its Agent mode before the first message; plan mode can be switched once the session has started. Where DSH offers agent teams, the 「启用智能体团队协作」 switch of its model menu can be turned on and off at any time too.
- When DSH asks to approve an operation, the client offers "Allow once / Reject"; when the Agent asks a question with `ask_user_question`, the client shows a form, or a list of choices in clients without forms. DSH Desktop can answer too, and the first answer counts. An approval or question DSH was already waiting for when the client opened the session reaches the client as well.
- Receive the Agent's todo list and progress updates for display as a plan or for use in a script.
- Type `/` for the commands DSH registers and the skills that can be invoked directly.
- Send text, images (PNG, JPEG, WebP, GIF), file links, the selections a client attaches and other files, which are uploaded to DSH like files added in DSH Desktop, and cancel a running task at any time.
- Keep sending while a reply is still running: as when Enter is pressed in DSH Desktop during a reply, each further message waits in the DSH queue and runs in a turn of its own once the one before it ends.
- Clients that support the steering extension (`_session/steering`, which the Codex and Claude ACP agents use too) can steer a running turn: as with steering in DSH Desktop, the model receives the input at the turn's next step. When no turn is running, the client sends it as a normal prompt instead.
- The client is told when each turn starts and ends, including turns that DSH Desktop, other clients or subagent results start, so it knows when they end.
- When the Agent hands work to subagents, the client's request stays open until the subagents finish and the Agent has replied to their results, as with the official DSH ACP agent.
- Delete a session from the client's history: DSH archives it, and it can be restored in DSH. Clients that support forking can continue a copy of a session, which DSH lists as a session of its own.
- MCP servers configured in the client (stdio and HTTP) are mounted for the session, and their tools belong to that session alone, as with the official DSH ACP agent. MCP servers configured in DSH itself work in the client's sessions too.

## Installation

DSH must be `>=0.2.2-rc.1` (`engines.dsh`: `>=0.2.2-rc.1`, no upper bound); automated checks cover 0.2.3-alpha.4.

- **DeepSeek Harness Desktop (from npm)**: open **Plugins → Add plugin** in the left sidebar, enter `@agents-anywhere/dsh-agent-bridge`, install it, enable it and restart.
- **DSH CLI (from npm)**: for example, for the `desktop` profile:

  ```bash
  dsh plugin --profile desktop add @agents-anywhere/dsh-agent-bridge
  ```

- **Direct from GitHub**: in **Plugins → Add plugin** or via the CLI:

  ```bash
  dsh plugin --profile desktop add https://github.com/anywhere-labs/dsh-agent-bridge
  ```

  Installing from Git runs the package's `prepare` build script locally. Because pnpm ≥10 blocks Git dependency `prepare` scripts by default, approve the build prompt on the first attempt (**Allow these scripts and retry** in the DSH UI, or add the printed key to `allowBuilds` in your profile's `pnpm-workspace.yaml` and re-run).

- **Local checkout**: run `pnpm install && pnpm run build`, then install the absolute repository directory (or `link:$PWD`) in DSH.

Once DSH loads the plugin, it writes a launcher on this computer:

| System | Launcher |
| --- | --- |
| macOS, Linux | `~/.agents-anywhere/dsh-agent-bridge/bin/dsh-agent-bridge` |
| Windows | `%USERPROFILE%\.agents-anywhere\dsh-agent-bridge\bin\dsh-agent-bridge.cmd` |

The launcher uses the Node.js runtime that DSH itself runs on (DSH Desktop included), so no separate Node.js installation is needed. DSH rewrites it every time it loads the plugin, so nothing needs editing after DSH is upgraded or moved.

## Native AAP v0.1 support

Alongside 100% ACP v1 compatibility, the plugin implements AAP v0.1 natively directly on DSH's official Session Controller (`aap.v1.Agents` and `aap.v1.Sessions`):

- **Unified snapshots & bounded pagination**: every `watch` stream begins with a full `Snapshot`, emits idempotent whole-item `*_upsert` frames, and paginates older turns with `get_timeline` bounded by `max_turns` and guarded by `epoch`.
- **Cascading selections & commands**: `inspect_context` and `set_selections` expose live DSH `model`, `reasoning_effort`, `permission`, pre-turn `preset`, `plan_mode` and `agent_team` options together with DSH slash commands and skills.
- **Send idempotency & queue controls**: `sessions.send` deduplicates retries by `client_msg_id`, broadcasts a single unified `UserItem`, and exposes real DSH queue IDs for `cancel_queued` and `promote_queued` (`steer` / `interrupt_and_send`).
- **Stateful interactions & polymorphic Slots**: approvals, `ask_user_question` forms and `plan_review` requests project into `Snapshot.interactions` so any connected client (or DSH Desktop) can resolve them atomically; subagent timelines (loaded lazily), Todo checklists (`todos`) and Plan documents (`plan`) appear as typed Slots, with child approvals bubbling up with `slot_id`.
- **Disconnect-safe execution & host-path attachments**: cancelling a watch stream or closing a stdio or MeshCall connection never interrupts a running DSH turn (use explicit `sessions.interrupt`); local images and files travel as host filesystem paths with zero Base64 bloat on wire frames.

## Connecting an ACP or AAP client

- **Agents Anywhere Connector**: reads `~/.agents-anywhere/dsh-agent-bridge/endpoints/<instance_id>.json` and connects directly via `Mesh.connect(new Router(record.router_url), { token: record.token })` + `connectMeshCall(mesh, { instance: record.instance_id })`.
- **ACP and AAP stdio clients**: set the full launcher path from the table above as the client's Agent command (it auto-detects ACP vs AAP v0.1 from the first frame by default); pass `["--protocol", "aap"]` or `["--protocol", "acp"]` to lock a specific protocol explicitly.
- **Connecting to other local agents (such as `pi`, `claude`, `codex`) in external ACP clients via the embedded Connector**: the plugin embeds Agents Anywhere Connector (automatically yielding when AA Desktop is running) and exposes its AAP v0.1 agents back over ACP v1:
  - List agents discovered by Connector: `dsh-agent-bridge --list-agents`
  - In any ACP client, add a custom ACP agent using the same launcher command with args `["--agent", "pi"]` (or copy the exact command from the **Orches** tab in the plugin panel).
  - Optional flags: `--no-enable` (do not auto-enable a disabled agent), `--connector-data-dir <dir>` (override Connector data directory). If Connector is not running yet, the launcher auto-starts DSH and waits for the embedded Connector unless `--no-start` is set.
- **Orchestrating other local Connector agents inside DSH as native subagents**: the plugin registers the `connector` LLM provider (`connector/pi`, `connector/claude`, `connector/codex`, ...) along with `connector_subagent`, `list_connector_agents`, `list_connector_sessions`, and `read_connector_session` tools:
  - Delegations from a DSH main session spawn native continuable DSH child subagent sessions that users can click into, inspect live, and follow up with directly (backed persistently by the same external Connector session);
  - External agent tool calls are translated into native DSH tool cards (`terminal`, `diff`, `read`, `search`, `web`, `generic`);
  - Blocking mid-turn permissions and forms from the external subagent bubble directly into the main DSH conversation as native approval/question cards.

## Management panel

Open the control panel on the **Plugins → Agent Bridge** detail page to inspect ACP and AAP v0.1 readiness, copy the ACP or AAP stdio connection command, inspect the local MeshCall Router URLs (`routerUrl`, `httpUrl`) and `instanceId`, configure automatic startup and its timeout (1–600 seconds, 90 by default), and check or repair the launcher. Copied diagnostics include local paths, client information, AAP transport status and session titles, but no endpoint tokens or message bodies. Checks do not start an app; repair refreshes the shared transport launcher without changing the default application.

The connection and session counts update live; **Refresh** reads a new snapshot manually. A session shared by several clients counts once. The panel does not list the connected clients for now; the copied diagnostics name them and their sessions. Interrupted live updates are marked and reconnect automatically. Refreshing keeps unsaved settings.

Clients implementing ACP’s draft `session/set_title` can rename DSH sessions through the bridge. The accepted title is saved in DSH and sent to attached clients. Renaming only a client’s local display does not change the DSH title.

Settings live in `startup.json` in the bridge directory (`~/.agents-anywhere/dsh-agent-bridge`), survive DSH shutdown, and are shared by editors using that launcher. Explicit `--no-start` disables automatic startup; `--start-timeout` overrides the saved timeout. Running instances are reused first; concurrent editor startup requests are serialized. The latest startup outcome is stored in `last-start.json`.

## Connection and automatic startup

The client connects to the plugin inside DSH. When no known DSH is running, it starts the selected default application and waits for its plugin. Next/Beta receive background arguments; older releases ignore them and open a window. The official Desktop has no background start: on Windows, Explorer starts it with its window hidden; on macOS it opens a window. It waits up to 90 seconds; `--start-timeout <seconds>` overrides the saved timeout, and `--no-start` disables startup. Put these arguments in the editor's launch arguments.

The launcher follows the plugin: it stays when DSH quits, for the next automatic start, and is removed when the plugin is disabled or uninstalled in DSH; the client then reports that the command does not exist. When another running DSH has also loaded the plugin, that DSH takes the launcher over instead.

In these cases the launcher says why and exits:

- The plugin is still not ready when the wait ends: usually the current DSH Profile has not enabled the plugin, or DSH is in first-run setup, recovery or an update.
- The plugin was removed while DSH was not running, so the launcher could not be removed with it: install the plugin again, and DSH writes a new launcher.
- DSH was uninstalled or moved: open DSH, and it writes a new launcher.

The DSH command line installed from npm and the AppImage build of DSH are not started automatically; open DSH first. Quitting DSH or unloading the plugin disconnects the client, and reopening the conversation reconnects it.

## Troubleshooting

The launcher can be run directly in a terminal:

```bash
~/.agents-anywhere/dsh-agent-bridge/bin/dsh-agent-bridge --check
```

`--check` connects to the running DSH (it never starts one) and prints the DSH version, the plugin version, whether approvals and questions are connected, and advertised AAP transport metadata (`protocolVersion`, `services`, `instanceId`, `routerUrl`, `httpUrl`). `--protocol <auto|acp|aap>` selects stdio protocol mode (`auto` by default, auto-detecting ACP vs AAP v0.1 on the first frame, or explicitly locking `acp` or `aap`). `--list` lists the DSH processes it can connect to; with several running, it prefers the default application chosen in the panel, and `--instance <instance ID>` picks another. `--version` prints only the plugin version. With the environment variable `DSH_AGENT_BRIDGE_DEBUG=1`, connection diagnostics are written to standard error.

The plugin's own log lines are in the DSH log and start with `agent-bridge`.

## Notes and limitations

- A new session is created in DSH only when its first message is sent, under the workspace of its working directory; merely connecting over ACP or requesting a new session leaves no empty session behind.
- MCP servers declared by the client start when a new session's first message is sent or when an existing session is opened, and stop when the client closes the session or disconnects. When a server does not start, that message or the opening fails and names the server. A stdio server's command must be an absolute path, and it runs in the session's working directory; the deprecated SSE transport is not supported.
- Sessions are shared: while the client is connected, messages sent to the session from DSH Desktop or other clients can use its MCP tools too. Clients that declare the same server (same name and configuration) share one connection; one session cannot hold two different servers under the same name, so the client that opens the session later gets an error. A server named like one configured in DSH replaces that one in the session. Mounting or unmounting servers changes the session's tool list, so the next turn cannot reuse the earlier cache.
- Audio input is not supported. Whether the client may attach images is decided once, when it connects, by DSH's default model (the model new sessions start with): clients are offered images only when that model takes image input, and switching a session to another model does not change this. After changing the default model, reconnect the client. Each message is checked again against the session's current model: a message with images for a model that does not take image input fails at once, before DSH creates the session or receives the message; a model that does not declare its input types is left to DSH, which accepts the images, as in DSH Desktop.
- Opening an existing session replays its latest 1000 messages; earlier history is available in DSH.
- When the client closes a session or disconnects, the tasks it started and that are still running are cancelled and the messages it queued are withdrawn; tasks started from DSH Desktop or other clients are unaffected.
- Deleting a session in the client cancels the client's own tasks in it first; a session DSH Desktop or another client is still running cannot be deleted from the client.
- While the client's request waits for subagents, whatever the Agent does in the session belongs to that request, including replies to messages sent from DSH Desktop. Cancelling it in the client returns at once and leaves the subagents running, as Stop does in DSH Desktop; closing the client does not stop them either.
- Subagents never ask a person. DSH starts them with the approval policy `never`, so an operation of theirs that would need approval is rejected on the spot, and `ask_user_question` fails inside a subagent; DSH Desktop shows nothing either. A subagent keeps the session's permission only when it is `danger-full-access` (or the experimental `auto`), so choose the permission before the Agent delegates.
- Whether a message can be sent while a reply is running depends on the client; the plugin declares the `promptQueueing` flag that clients check for it. When the reply ahead is cancelled or fails, the messages the client queued behind it are withdrawn and need to be sent again, because DSH does not go on with its queue after such a reply.
- When the client stops reading the plugin's output for a long time (for example because it hangs), the plugin disconnects it; reopening the conversation reconnects.
- Clients without forms show single-choice questions, plan reviews included, as a list of choices; a question that takes several choices or a typed answer must be answered in DSH there, and the conversation says so.
- The Windows connection (a named pipe) has not been verified on a real machine.

## Data and security

- The local ACP and AAP bridge needs no AA account. Cloud features in the AA workbench contact the configured Connector’s service. The workbench and plugin routes require an authenticated DSH owner.
- The embedded `meshcall-router` binds strictly to `127.0.0.1` with a `0600` auth file containing no `anonymous` permissions and two scoped 256-bit API keys (`server` restricted to registering `instance_id`, `client` restricted to calling the bridge services and `meshcall.router.v1.Registry/*`).
- Discovery records (`endpoints/<instance_id>.json`) are written atomically with `0600` permissions (owner-only readable) and regenerated on every DSH startup.
- A local user who can run the launcher or read `0600` endpoint records can use every DSH session on this computer, just as in DSH Desktop; so can the programs that user runs through the client API.
- Stdio MCP servers declared by the client are started by DSH as the current user and, like the MCP servers configured in DSH itself, do not run in DSH's sandbox.

## Connecting from other programs

Programs (including Agents Anywhere Connector) can connect directly to the embedded `meshcall-router` using `meshcall` and `@anywhere-labs/aap/meshcall`, or use `@agents-anywhere/dsh-agent-bridge/client` to open ACP connections (`openAcpStream()` / `openAcpCall()`) and native AAP v0.1 clients (`openAapClient()`).

```ts
// Option 1: Direct MeshCall Router connection (AA Connector style)
import { connectMeshCall } from '@anywhere-labs/aap/meshcall'
import { Mesh, Router } from 'meshcall'
import { listInstances } from '@agents-anywhere/dsh-agent-bridge/client'

const [record] = await listInstances()
const mesh = await Mesh.connect(new Router(record.router_url), { token: record.token })
const aap = connectMeshCall(mesh, { instance: record.instance_id })
const { agents } = await aap.getAgents()
```

```ts
// Option 2: Convenience client API (ACP + AAP)
import { client } from '@agentclientprotocol/sdk'
import { connectDsh } from '@agents-anywhere/dsh-agent-bridge/client'

const dsh = await connectDsh()
const acp = client({ name: 'my-tool' }).connect(dsh.openAcpStream())
const aap = dsh.openAapClient()
```

This API connects to a running DSH; it does not start Desktop automatically. The contract, its compatibility rules and the whole client API are in the [technical notes](TECHNICAL.md#local-rpc).

Programs that want the automatic start but cannot run the launcher (on Windows, for example, those that start processes without a shell and so cannot run a `.cmd`) can read `dsh-agent-bridge.json` beside the launcher: it names the program the launcher runs, its arguments and its environment variables, and starting it that way works as running the launcher does. The format is in the [technical notes](TECHNICAL.md#endpoint-records-and-the-launcher).

## Development

Requires Node.js `^22.19.0 || >=24.0.0` and `pnpm`.

```bash
pnpm install
pnpm run build      # Builds lib/* (inlining @anywhere-labs/aap) and verifies panel externals
pnpm run typecheck  # TypeScript check across host, panel and tests
pnpm run test       # Unit and in-process DSH Host integration tests
pnpm run check      # Full headless gate (typecheck + build + test)
```

For architecture, wire contract, local RPC client API and detailed test coverage, see the [technical notes](TECHNICAL.md).

## Publishing

```bash
pnpm publish --access public
```

`prepublishOnly` automatically runs `pnpm run check` before publishing.

### Multiple applications and pinned editors

Next, Beta and official Desktop share the ACP directory but register their own executable, versions, data directory and Profile. The **Preferences** and **Startup** settings on the plugin detail page apply machine-wide. The first registration becomes the default; opening another app does not change it. If the default is unavailable, available Next/Beta registrations are preferred.

Connections prefer the default app, then another instance with the same Profile directory, then other running instances. Auto-start happens only when no known DSH is running. A running app whose plugin is not ready is awaited, not launched again. Next/Beta receive background arguments (older releases still need an update). Official Desktop receives neither Next arguments nor a forced-new-instance flag; on Windows, Explorer starts it with its window hidden, and on macOS it shows a window.

Keep the editor command unchanged and set args to `["--app", "next"]`, `["--app", "beta"]`, `["--app", "official"]`, or copy the application ID arguments from the panel. Multiple installations or Profiles of one kind require an ID. A pinned editor never falls back to another app or starts a second DSH alongside a running one; quit the other app or change the selection first.

The list contains applications that have loaded the updated plugin and whose files still exist. Older plugins remain connectable as running instances; update and load the plugin in each app before choosing a default. Repairing the launcher does not change the default. Retained CLI settings bind both the data directory and Profile to an application. Unbound legacy CLI settings require saving again rather than guessing a data directory.
