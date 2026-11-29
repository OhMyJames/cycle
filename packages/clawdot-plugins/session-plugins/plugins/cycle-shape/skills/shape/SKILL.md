---
name: shape
description: The rules a shaped work item keeps. Use when shaping a work item (rewriting or splitting it so it can be built) or when checking one that was shaped.
---

# Shaping a work item

The same rules serve the one who shapes a work item and the one who checks it. The project's own rules for work items (sections, labels, templates) come with the task; where they say more, follow them.

## What the result keeps

1. **Nothing is lost.** Every sentence of the original and its comments lands somewhere in the result (in a split, in one of the parts).
2. **Nothing is invented.** What is added has grounds in the original, its comments or the code, and names the file. What has none is written under 「待确认」, not as fact.
3. **One work item, one PR.** Each work item is one Level-1 business unit: one goal and one end-to-end set of criteria, deliverable in one PR. A full-stack requirement that fits one PR stays one work item: the loop runs its internal steps itself. Split only when it is more than one PR or its parts can ship on their own. Do not split it into technical sub-tickets.
4. **A Feature has 「非目标」.**
5. **A person can read it.** Every description opens with two or three sentences for a person, before its first heading.
6. **Nothing reads two ways.** Two readings that lead to different work are a question for a person, not a guess.
7. **The title** is an action and its object, in words a user sees. No type prefix (`feat(...)`, `fix(...)`, `Epic：`, `调研：`) and no work item number.

## Acceptance criteria

The loop decides whether the work is done by running the criteria's commands. A criterion that cannot fail lets unfinished work through, and a person approving the work item will rarely see it. Most findings against shaped work items have been this.

- Each criterion's command checks what the criterion says: it names the test (file and case) that a change adds or that proves the behaviour, not only `bun run check` or a whole directory.
- A criterion that already passes on the base branch is not a criterion of new work, unless it says it guards against a regression.
- Open the test file or directory a command names, and the code under test, before writing or accepting the criterion.
- What only a person can see (how it looks, how it feels) goes under 「合并后由人验收（不进 Loop）」, not under 「验收标准」.

## Checking a shaped work item

Check each rule above against the original and the code, and verify before you judge: open the files and run the commands behind at least three of the claims about the code. A criterion its command cannot fail, a fact the code contradicts, or something lost or invented is a "major" finding.
