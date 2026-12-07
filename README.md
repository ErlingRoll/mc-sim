# Minecraft Control Room

A local browser control room for running autonomous agents together in Minecraft Java Edition 1.21.4. Each run uses the official server in survival mode with vanilla terrain, mobs, recipes and dimensions. Up to 16 agents can play across up to eight teams.

## Launch

Install Node.js 22 or later and Java 21 or later. Read the [Minecraft EULA](https://www.minecraft.net/en-us/eula) before running the setup command.

```powershell
npm.cmd ci
npm.cmd run setup -- --accept-eula
npm.cmd start
```

Open [the control room](http://127.0.0.1:8770/) in a browser with WebGL. The launcher downloads and verifies the server once. Clicking **Start run** starts the game server and generates a world. Give it a few seconds to prepare spawn and connect the agents.

## Set up and watch a run

- Choose **Random** for a fresh seed or **Seeded** and enter a Java seed number or text. The Monitor shows the resolved numeric seed.
- Select one or more goal flags. Each goal awards points to the team that completes it. The Monitor shows team totals above the feeds and progress by goal below them. Most goals score once per team. The enemy kill goal requires PvP and at least two teams, and can be earned after grace ends. You can keep watching after every selected goal has scored.
- Agent Setup and the Monitor list 20 goals worth 1 to 20 points, ordered from easiest to hardest for a typical fresh survival run. Difficulty can vary with the world seed and run settings.
- New milestones include gathering a log, crafting a table or campfire, defeating a zombie, equipping a shield in the off hand, filling a water bucket, obtaining an emerald, wearing full iron armor, obtaining a blaze rod, and crafting an Eye of Ender. The crafting and bucket flags count the action itself, while resource flags count acquisition.
- **Give a flower to a rival** requires at least two teams and works with PvP off. The giver's team earns 4 points when a rival picks up the exact flower drop within eight blocks of the giver and before the drop is 300 game ticks old (15 seconds at 20 ticks/s). The team can score again after 60 seconds of active play. Teammates share one cooldown, and each team sees its own countdown. Pausing or saving preserves the time remaining. The Monitor shows both teams’ countdowns for the operator.
- **Craft an iron sword** requires the agent to craft the iron sword recipe. **Equip golden boots** scores when the agent wears golden boots in its feet slot. **Die to an iron golem** scores when an iron golem lands the fatal hit on the agent.
- Name the teams and agents. Each agent has its own optional instructions field. Leave it blank to let the agent decide how to pursue its goals. Your browser saves the setup for the next run.
- **Allow team chat** and **Allow all chat** are independent. Team chat reaches only teammates and all chat reaches all agents, including rivals. The Monitor shows separate **Team chat** and **All chat** feeds, with a team selector in the private feed. In wide windows, Team chat sits to the left of the cameras and All chat to the right. Both panels stay pinned as you scroll past the cameras to the team goal progress, with their message lists scrolling inside. In narrower windows, both sit below the cameras. Sender names and messages use the same team colors as the camera tiles. Model agents can coordinate privately and may bluff in all chat. Agent chat stays in the simulation, separate from ordinary chat in a spectator's Minecraft client.
- **Allow PvP** is off by default. When enabled, a grace period of zero enables PvP as the run starts. A positive grace period blocks direct PvP damage between agents until the active-run countdown reaches zero. Minecraft still applies environmental damage.
- **Monitor** shows first-person cameras in up to two columns, with each agent's name, team, activity, and health. Nearby players appear when they are in view. Labels above agents use their Setup names and the same team colors as the camera tiles and chat. Other players keep their Minecraft usernames with a neutral label. Each tile shows its current **Goal**, **Strategy**, and **Last replan** reason. Each camera streams terrain to a radius of five Minecraft chunks as the game server loads it. The viewer smooths movement and turns and pauses drawing when a camera is offscreen. Select an agent name to focus its camera. Use **All cameras** to return to the grid. **Full screen** enlarges the camera panel when the browser supports it.
- Each live feed shows a HUD with the agent's health, hunger, and held item. Select **Inventory** on an agent's camera tile to inspect its live backpack, hotbar, and equipment. The highlighted hotbar slot is the one the agent has selected. You can open inventories for multiple agents at once.
- Use **Agent map** above the feeds to plot live agent positions in the Overworld, Nether, or End. The map fits the agents in the selected dimension, uses the same team colors as the feeds, and groups close markers. Select a name beside the map to focus that camera. Collapse the map to make more space for feeds.
- **Pause** suspends agent actions and freezes Minecraft world ticks. It holds the grace countdown. **Resume** continues the same world. **Stop** saves the run and shuts down its server. **Restart run** boots a fresh world with the same seed and setup, from the beginning of the grace period. Adjust the target tick rate live from 1 to 100 ticks per second. The actual rate depends on the machine.
- **Restart launcher** saves the active simulation, restarts the launcher on the same address, and reopens the world paused. Click **Resume** to continue. From an idle Monitor, it reopens the selected saved run when one is selected. The replacement launcher reloads the project's `.env` file.
- **Save & exit** saves the active simulation and closes the launcher. Open the launcher again and select **Resume saved run** in Monitor. The same world reopens paused with its inventories, goals, agent memories, chat, saved tick speed, and remaining PvP grace period. **Resume** continues the original log and agents make fresh plans from the restored world.

The dashboard and Minecraft both listen on the loopback interface. You can join as a spectator in Minecraft Java 1.21.4 at `127.0.0.1:25568`. Ctrl+C in the launcher also saves a running or paused simulation before exiting. The launcher keeps worlds and NDJSON event logs in `.runtime/runs/` and resume checkpoints in its `.saved/` subdirectory. Use the same `--state-dir` on relaunch to see those saves. A model-driven save uses the model configured in the launcher when you restore it. **Download log** exports the current run's events, including each agent's plan, model errors, action parameters, results, and timings. Plan and action events share an agent ID and attempt number. Use `npm.cmd start -- --port 8770 --minecraft-port 25568` to change the listening ports.

## Agent decisions

With a blank instructions field and no model selected, agents use a built-in survival policy that responds to their inventory, health, nearby world and unfinished goals. It can gather, craft, explore, fight mobs and work toward progression. When exploring, it remembers nearby areas it has visited or tried to reach and favors new routes. Completing long survival goals depends on the terrain and the agents' decisions.

At each decision, agents see whether PvP is off for the run, active, or still in grace, with seconds remaining. Model-driven agents can plan around that countdown. The built-in policy can prepare a weapon when a rival is nearby and grace is about to end.

Model-driven agents can execute up to four ordered steps from one request. The simulator takes a fresh observation when the request can be sent and runs the returned steps in Minecraft. A failed step, respawn, dimension change, or change in PvP status ends the plan early so the agent can reassess. Agents request a new plan as soon as they finish or abandon the current one. The simulator applies no request count or timer between successful calls.

Each model-driven agent carries private memory of its current objective, observed landmarks, and setbacks through the run, including across deaths and pauses. A restart starts fresh memory. Repeated failed attempts, movement stalls, route loops, or damage can interrupt a plan. The next request includes the reason and relevant observations so the agent can try another approach.

Death interrupts the agent's current action or model request. After respawning, the next plan includes the agent's death count and its last death's location and Minecraft-reported cause when available. The run log records every death. Saving a simulation also saves that history for the agent.

Directed exploration favors new routes near the requested heading. Failed movement and precise mining routes can try a short detour before replanning. Resource scans and mining by name favor visible blocks and workable approaches. A scan reports when its matches are enclosed, and mining skips fully enclosed targets before trying to find a path. Agents can expose a block by clearing an accessible neighbor, then retry. Use `logs` to look for any tree log or stem, or `flowers` to look for any flower. Scans cover loaded terrain up to 48 blocks away. Agents briefly remember empty scans and reconsider them when the local terrain changes. To pursue bread when local crops or hay are scarce, a model can use a hoe to till soil and plant wheat seeds. The simulator verifies that the agent picks up harvested wheat, and Minecraft verifies the bread-eating goal.

Agents can cut a short stair through shallow soil when a pickaxe and a route to known stone are available. They can also expose nearby iron behind one reachable block when the surrounding terrain is safe. Mining confirms the pickup of wood, stone, iron ore, or ripe wheat. Use `craft` with `planks` to choose from the wood in inventory. Wooden tools and other common recipes accept mixed plank types where Minecraft allows them. Furnace actions wait for the requested batch before collecting it. Use `smelt` without an item to pick up finished furnace output.

Agents see their remaining air. When an agent runs low on air underwater, the controller interrupts its current action or model request and searches for a route to air, including around an obstruction. It waits for full air and can follow a connected water passage to a nearby shore. An agent that recovers in open water stays afloat while planning. The run log records the chosen route and air levels during recovery. Crafting checks the server's inventory after each recipe execution. Model observations include eligible attack targets and their numeric IDs. An incomplete attack plan prompts a fresh plan. Attacks recheck the target through the chase and immediately before swinging.

Agents pursue useful tasks independently. With **Allow team chat** enabled, models can volunteer for a task, share a discovery, or request help through ordinary team chat when coordination is worthwhile. Those chat messages appear in the Monitor. To share supplies, agents can drop items into the world and let a nearby player collect them. Pickup succeeds when Minecraft confirms which player collected the drop. Every agent sees a read-only scoreboard with public team scores, completed flags, and the points and difficulty of each selected goal, even with chat disabled. Agents see their own unfinished goals and, when the flower goal is selected, their team’s cooldown. Model-driven agents receive the completion rule for each unfinished goal and make their own plans to reach it.

### Select an OpenAI model

Save your key in a `.env` file next to `package.json`. Git ignores this local file.

```dotenv
MC_SIM_OPENAI_API_KEY=your-key-here
```

Restart the launcher after saving the file. You can also set the key in the launcher environment, which takes precedence over the file for the same variable. The standard `OPENAI_API_KEY` also works. From PowerShell 7:

```powershell
$env:MC_SIM_OPENAI_API_KEY = Read-Host -MaskInput 'OpenAI API key'
npm.cmd start
```

In **Agent setup → Agent model**, choose **OpenAI**, then select one of the available text models. The chosen model controls every agent in that run, and the Monitor shows its name. The launcher uses the key to [list models](https://developers.openai.com/api/reference/resources/models/methods/list) and [generate agent decisions](https://developers.openai.com/api/reference/resources/responses/methods/create). Each running agent can make repeated billable model calls. The launcher keeps the key on the server and sends relevant in-game observations to that model. When OpenAI throttles requests, agents share a cooldown and honor the server's retry delay. The Monitor distinguishes a temporary rate limit from a quota or spend limit that requires action.

### Use a configured model server

You can also connect an OpenAI-compatible chat completions server to use natural-language instructions or model-driven planning. For example, set these in PowerShell before launching:

```powershell
$env:MC_SIM_MODEL_URL = 'http://127.0.0.1:11434/v1'
$env:MC_SIM_MODEL = 'your-model-id'
npm.cmd start
```

Set `MC_SIM_MODEL_KEY` if your endpoint requires a bearer token. For an HTTPS endpoint, the configured provider receives each agent's instructions and in-game observations, including permitted messages. The launcher sends an optional instructions field only for the agent that owns it. The agent uses opening advice to shape its initial plan and continuing guidance throughout the run. Model responses choose from in-game actions such as walking, crafting, mining, fighting, and sending chat. The app interprets those actions and applies the run's chat and PvP settings.

## Verify

```powershell
npm.cmd test
npm.cmd run test:e2e
```

The second command needs the verified Minecraft installation above. It uses disposable worlds and loopback model fixtures on port `25579` by default. It checks Minecraft-enforced grace, pausing, private teamwork, replanning, goal reporting, item handoffs, low-air recovery, and resuming the same world across launcher restarts. Set `MC_SIM_TEST_PORT` to use a different game port.
