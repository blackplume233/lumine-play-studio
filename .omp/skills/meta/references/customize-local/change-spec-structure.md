# Change Local Spec Structure

When the user wants to change the engineering conventions AI follows, add new spec layers, or adjust monorepo package mapping, edit `.memerig/spec/` and `.memerig/config.yaml`.

## Read These Files First

1. `.memerig/config.yaml`
2. `.memerig/spec/`
3. `.memerig/workflow.md` planning artifact guidance and Phase 3.3
4. Current task `implement.jsonl` / `check.jsonl`

## Common Needs

| Need | Edit location |
| --- | --- |
| Add backend/frontend/docs/test spec layer | `.memerig/spec/<layer>/` or `.memerig/spec/<package>/<layer>/` |
| Add shared thinking guides | `.memerig/spec/guides/` |
| Record adopted desired future direction | The template's designated attractor document (for example `.memerig/spec/attractor.md`) using its adopted method |
| Adjust monorepo packages | `packages` in `.memerig/config.yaml` |
| Change default package | `default_package` in `.memerig/config.yaml` |
| Control spec scanning scope | `spec_scope` in `.memerig/config.yaml` |
| Make a task read a new spec | Task `implement.jsonl` / `check.jsonl` |

## Add A Spec Layer

Single-repository example:

```text
.memerig/spec/security/
├── index.md
└── auth.md
```

Monorepo example:

```text
.memerig/spec/webapp/security/
├── index.md
└── auth.md
```

`index.md` should include:

- What code this layer applies to.
- Pre-Development Checklist.
- Quality Check.
- Links to specific guideline files.

## Update Context

Adding a spec does not mean every task automatically reads it. The current task must reference it in JSONL:

```bash
python ./.memerig/scripts/task.py add-context <task> implement ".memerig/spec/webapp/security/index.md" "Security conventions"
python ./.memerig/scripts/task.py add-context <task> check ".memerig/spec/webapp/security/index.md" "Security review rules"
```

## Change Monorepo Packages

Example `.memerig/config.yaml`:

```yaml
packages:
  webapp:
    path: apps/web
  api:
    path: apps/api
default_package: webapp
```

After editing, run:

```bash
python ./.memerig/scripts/get_context.py --mode packages
```

Use this output to confirm AI can see the correct packages and spec layers.

## Notes

- Specs are user project conventions and can be changed according to project needs.
- Do not put temporary task information into specs; put temporary information in the task.
- Do not put long-term conventions only in agents or commands; preserve them in specs.
- An attractor is desired future direction, not a current code contract. Only construct or maintain one when the selected template/project adopts that method or the user explicitly asks; file presence is not adoption.
- After changing spec structure, check whether existing task JSONL files still point to files that exist.
