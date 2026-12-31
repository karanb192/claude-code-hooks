# Hook latency results

- Machine: Apple M5 Pro (darwin arm64)
- Node: v26.13.0
- Date: 2026-12-31
- Samples: 1 warm-up (discarded) + N=50 per hook, fresh process per invocation; Node alone is timed once beside every sample

| Hook | Median (ms) | Above Node alone | Min | Max | Mean |
|------|------------:|-----------------:|----:|----:|-----:|
| Node alone (an empty script) | 58.5 | | 52.7 | 66.5 | 58.2 |
| block-dangerous-commands.js | 69.8 | 11.4 | 64.5 | 73.7 | 69.7 |
| case-insensitive-guard.js | 62.9 | 4.4 | 57.1 | 67.4 | 62.9 |
| git-safety.js | 67.2 | 8.5 | 61.3 | 69.6 | 66.5 |
| protect-secrets.js | 63.9 | 5.5 | 59.4 | 66.6 | 63.6 |
| protect-tests.js | 63.4 | 4.2 | 61.7 | 66.4 | 63.4 |
| config-guard.js | 62.6 | 5.3 | 59.0 | 66.9 | 62.6 |
| instructions-audit.js | 62.6 | 3.9 | 57.0 | 66.0 | 62.3 |
| guard-pack.js | 101.6 | 42.5 | 97.9 | 104.3 | 101.6 |
| subagent-spawn-cap.js | 60.5 | 3.5 | 57.0 | 67.8 | 60.7 |
| auto-stage.js | 117.3 | 58.7 | 108.8 | 122.1 | 116.6 |
| format-code.js | 89.7 | 30.7 | 86.1 | 95.2 | 89.7 |

Single-machine spot measurement. The first row is Node starting and ending with
no hook in it, which differs a lot between machines and Node builds. "Above Node
alone" is a hook's median less the median of the Node-alone samples timed beside
it: the hook's own share. Treat the medians as what a call typically cost on
this machine, not as a limit and not as a cross-machine latency ladder.

Reproduce: `node bench/run.mjs --n=50 --write`
