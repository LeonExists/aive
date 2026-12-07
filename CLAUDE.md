# Model selection for subagent-driven development

Results come first, cost second. Use the cheapest model that will reliably do the task well. Never downgrade a task that is hard, risky or architecture-defining.

## Roles and models

| Role | Model ID | Why |
|---|---|---|
| Orchestrator, planning, architecture, hard debugging | `bedrock-anthropic-eu-opus-55-expensive[1m]` | Strongest model, 1M context for the full spec and codebase |
| Final phase review, spec compliance check | `bedrock-anthropic-eu-opus-55-expensive[1m]` | Catches subtle design errors; worth the cost once per phase |
| Feature implementation (default worker) | `bedrock-anthropic-eu-sonnet-55-expensive[1m]` | Near-Opus coding quality at lower cost; the workhorse |
| Per-task code review, test writing | `bedrock-anthropic-eu-sonnet-55-expensive[1m]` | Reliable, thorough, cheaper than Opus |
| Simple, well-specified tasks (boilerplate, renames, docs, config) | `bedrock-anthropic-eu-sonnet-46-affordable[1m]` | Good enough when the task is fully specified |
| Search, file lookup, summarizing logs, running tests and reporting | `bedrock-anthropic-eu-haiku-55-cheap[1m]` | Fast and cheap for read-only work |
| Independent second-opinion review on critical code (compositor, renderer, installer/uninstaller) | `claude-router-6f70656e61692d676c6f622d736f6c2d36322d657870656e73697665` (openai sol 6.2) | A different model family spots different bugs |

## Rules
- Escalate: if a worker fails a task twice, or the reviewer finds design problems, redo it with the next stronger model (Haiku → Sonnet 4.6 → Sonnet 5.5 → Opus 5.5).
- Don't use older models when a newer one exists in the same tier: avoid opus-48, opus-46, haiku-45 and sol-61 unless a newer model is unavailable.
- Reserve other gateway models (luna-6, terra-61, ergo-10) for experiments only, not for project code.
- Parallelize cheap read-only subagents freely; keep the number of parallel Opus subagents small.
- Always pass each subagent only the context it needs: the relevant SPEC.md sections, file paths and interfaces.
