---
name: research
description: The rules a research report keeps. Use when researching a question in a codebase for a work item, or when checking such a report.
---

# Research

The same rules serve the one who writes a research report and the one who checks it.

## What the report keeps

1. **It stays in scope.** Work within the work item's 「方法与范围」, and nothing beyond it.
2. **Every question has an answer.**
3. **Every answer has evidence:** a file path with a line number, or a command and what it printed. A conclusion without evidence is a guess.
4. **What was not confirmed says so.** What needs a person, needs the network, or was refused is written as 「未验证」 with the reason. Do not guess.
5. **No secrets.** Name an environment variable or a key by its name alone, never as `NAME=value`, not even with a placeholder value.
6. **Follow-ups follow from it.** Each follow-up draft rests on something the report found.

## Checking a report

Check each rule above. Verify before you judge: pick at least three pieces of evidence from the report and check them yourself (open the file at that line, run the command). Evidence that does not hold is a "major" finding.
