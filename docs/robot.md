# Robot in the simulator (experimental)

`opensky-robot` lets you talk to a robot while it moves. You can say “no, the tangerine” halfway through reaching for an apple. The robot stops at once and holds its pose. Then the model plans again with what was cancelled and how far it got. It never finishes the old grasp.

This is a simulator-only experiment for [#232](https://github.com/saadkamal/opensky/issues/232), which follows up on [#45](https://github.com/saadkamal/opensky/issues/45). It drives a Unitree G1-D with Dex1 grippers in [unitree_sim_isaaclab](https://github.com/unitreerobotics/unitree_sim_isaaclab). It refuses to control a real robot. It has not been tested on hardware, and real equipment would need its own design and safety review.

## How it differs from desktop control

- **Motions are slow, so they run as jobs.** A reach takes seconds. Each motion starts as a goal that the CLI polls, and the session keeps listening the whole time. Only one motion runs at a time.
- **Speaking stops the robot before the model hears it.** A new line first ends the model turn in progress, so that turn can't start another motion. Then it cancels the running goal (`cancel_goal`), which makes the arms hold where they are. Only then does the model receive what you said, what was cancelled and where.
- **Every command is for the simulator.** `move_ee`, `get_ee_pose` and `check_reach` always carry `target: "sim"`. The launcher rejects arguments a tool doesn't take, and its gripper, base and cancel tools take no target, so at startup the CLI reads the launcher's tool list and refuses to run if a target appears or disappears anywhere. Each goal must report `target: "sim"`; one that doesn't is cancelled, and nothing moves again until a stop is confirmed.
- **A lost simulation gets no more commands.** Before each motion the CLI checks that the simulation still runs. If it stopped, or the launcher can't be reached, no move, gripper or base command is sent again in that session, even if the launcher comes back.
- **A stop counts only when it is confirmed.** After the cancel, the CLI asks the launcher whether any goal is still running. If the cancel fails, times out or a goal keeps going, the CLI says so, the model is told the robot may still be moving, and no motion can start until a stop is confirmed. Only you can try again, with Ctrl+C.
- **A cancelled motion stays cancelled.** A stopped job sends nothing more and its late result is dropped. Nothing is retried. The model is told not to resume a cancelled motion unless you ask again.
- **Each motion is checked as a whole first.** A skill computes every pose it will send before the first command. One invalid argument, or more than one motion in a model reply, and nothing in that reply runs. A pick also checks that the fruit hasn't moved since it was planned.

## Run it

You need the simulator and its launcher running, with the supermarket task (`Isaac-Supermarket-Shopping-Assistant-G1D-Dex1-Joint`) and the robot standing at the produce counter. The CLI expects the launcher on this computer. For a launcher on another machine, forward its port:

```sh
ssh -N -L 18090:127.0.0.1:8090 <simulator host>
```

Then set a DeepSeek key and talk to it, one line per utterance:

```sh
export DEEPSEEK_API_KEY=…
npm run robot -- --launcher http://127.0.0.1:18090
```

| Option             | Meaning                                                                  |
| ------------------ | ------------------------------------------------------------------------ |
| `--launcher <url>` | The launcher, on `localhost`, `127.0.0.1` or `[::1]`. Default port 8090. |
| `--provider <id>`  | `deepseek` (`DEEPSEEK_API_KEY`) or `custom` (`OPENSKY_CUSTOM_BASE_URL`). |
| `--model <id>`     | Model ID. Defaults to `deepseek-flash` for DeepSeek.                     |
| `--json`           | Print NDJSON events on stdout, each with `t` in seconds since the start. |
| `--script <file>`  | Read utterances from a JSON file instead of stdin.                       |
| `--timeout <s>`    | End the session after this many seconds.                                 |
| `--skip-approval`  | Start motions without asking. Only when you watch the simulator.         |

### Repeat an interruption

A script makes an interruption at a given point repeatable. Each entry is said after `after` seconds, or once a motion has been in the phase `when_phase` for `running` seconds:

```json
[
  { "say": "Get me an apple." },
  { "when_phase": "pregrasp", "running": 1.5, "say": "No, the tangerine." }
]
```

The phases of a pick are `check`, `open`, `pregrasp`, `approach`, `grasp`, `close` and `lift`. With `--json`, the events include `utterance`, `reflex` (`ms` from the utterance until the stop was confirmed or failed, `confirmed`, the phase and progress), `replan` (`ms` until the model answered), `start` (`since_utterance_ms`), `phase`, `done`, `failed`, `stale` (a stopped job's late result, dropped), `say` and `reply`.

## Approve and stop

Each motion asks for approval before it starts, on the controlling terminal, the same way as the [command line](cli.md#approve-clicks-and-typing): type the code it shows to allow that one motion, or anything else to refuse it. A refused motion sends nothing. The model and stdin can't approve. Without a terminal, every motion is refused.

When stdin is a pipe or a script, saying something while a motion waits for approval withdraws it. When you type into the same terminal, refuse first, then say what you want.

Ctrl+C stops the motion and waits for you, even when you had just said something and its stop was still pending. If an earlier stop wasn't confirmed, Ctrl+C sends it again. Press it again within two seconds to exit. On exit, the CLI cancels any goal and waits until it no longer polls the launcher.

## Skills

| Skill   | What it does                                                                                    |
| ------- | ----------------------------------------------------------------------------------------------- |
| `pick`  | Apple (left arm) or tangerine (right arm): open, approach from above at 70°, grasp, lift 12 cm. |
| `home`  | Open one gripper, dropping what it holds, and bring that arm to rest.                           |
| `reach` | Move one hand to a pose in the base frame, inside a fixed box in front of the robot.            |
| `grip`  | Open or close one gripper.                                                                      |
| `drive` | Drive the base up to 0.5 m and turn up to 90°.                                                  |

The model can also `look` through a camera, `find` objects, read the robot's `state`, `hold` the current motion and `say` a sentence. `find` and `pick` use the simulator's object positions, not the cameras.

## What we measured

In the simulator on a remote GPU host, through an SSH tunnel, with DeepSeek `deepseek-flash`. “Get me an apple”, then “No, the tangerine” 1.5 s into the reach to the apple:

| Run | Stop (`reflex`) | Model answered (`replan`) | Next pick started | Result                    |
| --- | --------------- | ------------------------- | ----------------- | ------------------------- |
| 1   | 115 ms          | 697 ms                    | 0.85 s            | Tangerine held after 30 s |
| 2   | 184 ms          | 593 ms                    | 723 ms            | Tangerine held after 30 s |
| 3   | 115 ms          | 483 ms                    | 621 ms            | Tangerine held after 29 s |
| 4\* | 115 ms          | 573 ms                    | after approval    | Tangerine held after 30 s |

\* With approval on a terminal. Runs 1–3 used `--skip-approval`. Stop includes one round trip through the tunnel. In separate measurements, a cancelled arm slid 2–4 mm while it slowed down, then held.

When the change of mind came after the gripper had closed on the apple, the model sent the left arm `home`, which opened the gripper and dropped the apple back into its basket about 5 cm from where it was, then picked the tangerine. It said it had put the apple back before that had happened.

## Known limits

- **Simulator only.** No real robot, and none of the physical checks a real one needs, such as contact force, joint deviation or a hand entering the workspace.
- **One scene.** Pick heights, approach angles and the standing position were measured for the supermarket produce counter. Other objects need their own numbers.
- **Ground-truth positions.** Picks use the simulator's object poses, not the cameras.
- **Stopping a gripper or the base.** A gripper command already sent finishes before the job ends. `drive` can only be stopped with the launcher's `emergency_stop`, which stops every command stream of the launcher. What that does to the arm hold is untested.
- **Dropping is a motion like any other.** `home` and opening a gripper release what the hand holds. Approval shows this, but with `--skip-approval` nothing asks.
- **Text only.** Voice input is a follow-up.
