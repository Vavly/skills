# Setup: write the repository profile

`SKILL.md` sends you to this file for `/task-manager setup`. The task manager has no project rule
of its own. It reads the rules of a repository from its **repository profile**: one file in the
runs root, outside every clone, that every clone of the repository reads ("The profile" in
[core.md](core.md)). This mode writes that file. The template is
[profile-template.md](profile-template.md), next to this file.

In this file, `L` is `node "<skill>/scripts/task-manager-ledger.mjs"`, as in `core.md`.

## Steps

1. Read the template in full. Run `L profile --checkout <absolute path of this checkout>`.
   - If `repo` is `null`, the checkout has no `origin` remote, so no repository profile can
     exist. Tell the user, and stop: each run then derives a profile for itself.
   - If `exists` is `true`, read the file: you update it. Keep each line that the user wrote,
     and every line of "Lessons", unless a source of step 2 proves it wrong.
   - Read each file of `checkoutFiles` too: an earlier version of this skill wrote a profile
     into each clone (`.claude/task-manager.md`). They are sources for this profile.
2. Read the sources of the project rules, where they exist:
   - `AGENTS.md`, `CLAUDE.md`, `.claude/rules/`, the README and the contribution guide;
   - the package scripts (`package.json`, `Makefile`, `justfile`, `pyproject.toml`, `Cargo.toml`
     or the equivalent);
   - the CI workflows (`.github/workflows/`): what starts a run on a PR, the job names, and the
     path filters;
   - the skills of the project (`.claude/skills/`): a review skill, a test skill, a PR skill;
   - `gh repo view --json nameWithOwner,defaultBranchRef,squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed`.
3. Write each section of the template to `profile-next.md` in your session scratchpad. Obey these
   rules:
   - Write only a command that a file of the repository gives. Do not guess a command.
   - Write "none" in a section that does not apply.
   - Write only lines that every later run needs. Leave out each line of one run: a plan of one
     run, the visible checks of its tasks, a choice for the end of one run, and a path outside the
     repository ("What goes where" in "The profile" in `core.md`). A run gives those lines to its
     own run profile.
   - A review skill is correct for the profile only if it runs in the reviewer's own context and
     starts no agent. If the project has none, write "none": the reviewer then does the review of
     its brief.
   - For "Attribution", use the instruction of the user or of the project. If neither gives one,
     ask.
4. Ask the user about each value that the sources do not give, and that changes what an agent
   does. Ask all the questions in one call. Do not ask about a value that you found. If two
   files of `checkoutFiles` give different values for one rule, ask which one is correct.
5. Remove the template comments. Show the user the change: the diff against the file of step 1,
   or a summary of each section for a new profile. List the lines that you left out because they
   belong to one run. On a yes, run `L profile --checkout <checkout> --write --file
   <profile-next.md> --expect <sha of step 1> --summary "setup"`. If it refuses because the
   profile changed, do step 1 again.
6. Tell the user: the path, a summary of each section in one line, and each section that says
   "none". Say that every clone of the repository on this machine reads this file, and that no
   commit carries it. If `checkoutFiles` was not empty, say that the skill does not read those
   files any more, and that the user can delete them. Do not delete them yourself. Each line in
   `warnings` names an absolute path: tell the user.

## Notifications

The ledger can notify the user when a question opens, when a run waits, and when a run is done.
The settings are per user and per machine, in `config.json` in the runs folder
(`$TASK_MANAGER_RUNS`, default `~/.task-manager/runs`). They are not part of the profile.

Do these steps after the profile is written. They have their own letters, N1 to N4.

- **N1.** Read that file, if it exists. If it has a `notify` key, tell the user its values, and
  go to N4.
- **N2.** Ask the user, in one call of its own: no notification, a desktop notification, a
  command of the user, or both. For a command, ask for the command.
- **N3.** On a yes, write the file. Keep every other key of an existing file:
  `{ "notify": { "desktop": true, "command": "<the user's command>" } }`. Leave out the key that
  the user did not choose. Do not write a command that the user did not give. On a no, write
  nothing, and stop here.
- **N4.** Run `node <skill>/scripts/task-manager-ledger.mjs notify-test`. Tell the user what each sender
   did. If a sender failed, give its reason, and do not try a different command yourself.

## The usage gate

The usage gate is not part of setup. It is a setting of the user for all runs:
`/task-manager usage-gate` ("Usage gate" in `SKILL.md`). If the user asks about it here, give
that command.
