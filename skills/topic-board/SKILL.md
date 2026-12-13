---
name: topic-board
description: Start the local, Vim-first web board of Mimir topics (status columns, TL;DR, actions and questions for the user, comments sent back to the orchestrator through Herdr), backed by an Org file. Use when the user asks to open, start, or show the topic board, or wants to review or comment on Mimir topics in a browser.
---

Topics are private and live in one Org file, TOPICS below:
`--topics PATH`, else `$MIMIR_TOPICS`, else `${NOTES_DIR:-~/notes}/mimir/topics.org`.
If it is missing, the board creates it from the mimir skill's
`templates/topics.org`. This skill's public repository holds no topic data.
Resolve this skill's real path through any install symlink; the server is
`scripts/board.py` beside this file (HELPER below), the page is `web/`.

## Start

```bash
python3 HELPER --open
```

It binds `127.0.0.1` only (default port 4387; `--port 0` picks a free one),
prints `Topic board: http://127.0.0.1:<port>/` and the TOPICS path, and opens the
browser. Run it in the background, or in its own Herdr pane, so it keeps
serving. Other flags: `--topics PATH`, `--pane PANE` (where comments go; default
`$HERDR_PANE_ID`, so start it from the orchestrator's pane or pass that pane),
`--no-seed`, and `--check` (parse TOPICS, print the topic count, exit).

Writes are atomic (temp file in the same directory, then rename); every change
request carries a per-process token, and a stale page gets a conflict and
reloads instead of overwriting. The page updates live when TOPICS changes, so
edit it in Emacs or let Mimir edit it while the board is open.

## What it shows

- **Board**: one column per status (Backlog, In progress, Needs you, In review,
  Waiting on merge, Done). Cards show title, TL;DR, open action, question, and
  feedback counts, and last update; Needs you cards are highlighted.
- **Topics**: every topic in full: status, TL;DR, Actions (checkboxes),
  Questions, and comments with replies.
- **Inbox**: everything waiting on the user across topics: open questions,
  unchecked actions, Needs you topics, and unsent draft comments.

Theme (Catppuccin Latte, Frappé, Macchiato, Mocha) is top right; a Vim-style
status line shows mode, pending keys, drafts, delivery target, and connection.

## Org schema (summary)

```org
* Topic title
:PROPERTIES:
:ID: short-slug
:STATUS: needs-you
:UPDATED: [2026-12-12 Sat 16:00]
:REPO: ~/src/project
:PLAN: [[file:~/.mimir/plans/2026-12-12-slug.org]]
:END:
** TL;DR
** Actions          *** TODO / DONE: things the user must do
** Questions        *** QUESTION / ANSWERED
** Comments         *** FEEDBACK / ADDRESSED, with :ANCHOR: :QUOTE: and **** Reply
** Log              - [ts] status old -> new
```

`:STATUS:` is one of `backlog`, `in-progress`, `needs-you`, `in-review`,
`waiting-merge`, `done` (missing or unknown is `backlog`); it is a property, not
a TODO keyword, so the user's agenda stays clean. Every section is optional;
other sections are kept verbatim, and untouched lines are never rewritten.
Comments on no topic go to a `general` topic.

## Keys

Leader is Space; a pending key times out after 300 ms and `Esc` clears it.
`g?` lists every binding and `<leader>p` runs any of them by name.

| Keys | Action |
| --- | --- |
| `]` `[`, `]g` `[g`, `gt` `gT` | next or previous tab |
| `j` `k`, `h` `l`, `gg` `G`, `C-d` `C-u`, `C-f` `C-b` | move; `h` `l` also switch between sidebar and main pane; counts like `5j` work |
| `H` `M` `L`, `zz` `zt` `zb`, `C-j` `C-k` | top, middle, bottom visible item; scroll the cursor; scroll without moving |
| `]]` `[[`, `{` `}` | next or previous heading or topic |
| `n` `N` | next or previous match for the filter, else open question or action |
| `Enter`, `o`, `i` | open, open the topic's doc, open the topic's items panel |
| `Esc` or `q` | close panel, doc, or sidebar focus |
| `<` `>` | move the topic to the previous or next status |
| `x`, `y` | toggle the focused action, yank the block's text |
| `/`, `<leader><CR>`, `<leader>/` | filter, clear the filter, grep all topics |
| `<leader>f`, `<leader>p`, `<leader>,` | find a topic or doc, command palette, opened topics |
| `gb`, `C-o` `C-i`, `m{a-z}` `'{a-z}` | alternate topic, jump list, marks |
| `<leader>a`, `C-e`, `<leader>1` `2` `3` | pin a topic, pin menu, go to a pin |
| `<leader>e` or `<leader><Space>` | toggle the sidebar |
| `<leader>ma`, `<leader>mg` | comment on the focused block (or selected text), general comment |
| `<leader>me`, `<leader>md`, `<leader>mD` | edit, delete, delete all drafts |
| `]r` `[r`, `<leader>ml`, `<leader>mt` | next or previous draft, list drafts, show all inline |
| `<leader>my`, `<leader>ms`, `<leader>mp` | copy drafts, send drafts to Mimir, pick the target pane |
| `<leader>mm` | comment action menu |
| `<leader>tt`, `<leader>tc` | cycle theme, compact cards |
| `g?` | help |

The comment editor is Vim (CodeMirror): it starts in insert mode; `<CR>` in
normal mode, `C-s`, `:w`, `:wq`, or `:x` saves; `q`, `Esc`, or `:q` closes and
asks before dropping changes; `:q!` discards.

## How comments reach Mimir

Drafts stay in the browser until submitted. On submit the board:

1. Records each comment as a `FEEDBACK` entry under its topic's Comments in
   TOPICS (quoted anchor included), in one write.
2. Sends one message starting `Topic board feedback:` to the target pane with
   `herdr agent prompt` (waiting until an idle agent starts working; one Enter
   if the prompt stalls).

If Herdr or the target pane is missing, the comments are still in TOPICS and
the toast says they were not delivered; Mimir finds them in its next read.
Mimir treats them like plan feedback: acts, replies under each one, and marks it
`ADDRESSED`.
