# Agent instructions

This repository is public. It defines how the agents work: skills, agent types,
the orchestrator charter, templates, and scripts. It holds generic tooling only,
never anything about the user's work.

- Never write personal data here: no notes, plans, wiki pages, rules, session
  output, usernames, hostnames, internal URLs, employer-specific tools, or
  absolute home-directory paths. That data belongs in `${MIMIR_HOME:-~/.mimir}`.
- Never write what the user is working on here: no project or topic names,
  statuses, docs, questions, or decisions, not even as examples or test
  fixtures (use generic placeholders such as "Example project"). Topic state
  lives in the user's Org notes (`${MIMIR_TOPICS:-${NOTES_DIR:-~/notes}/mimir/topics.org}`),
  which the topic board reads; this repo only holds the code that renders it.
- A session here is not the orchestrator unless the user invokes the `mimir`
  skill. Subagents and delegated agents never take that role; they do their task
  and return `BLOCKED: <question>` instead of guessing.
- Commit and push finished, validated changes to `main` without asking. Since
  the repository is public, check the staged diff for personal data first.
- Keep skills portable: resolve paths from the skill's real path, keep
  `name`/`description` frontmatter, and match the style of existing skills.
- Validate changes: `bash -n sync.sh`, `python3 scripts/test-mimir-wiki-hook.py`,
  and each skill's tests (`python3 skills/*/scripts/test_*.py`).

## Communication

Always be concise but specific.
