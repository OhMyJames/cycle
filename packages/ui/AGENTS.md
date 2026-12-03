# packages/ui

Built with [ui-sdk](https://ui-sdk.dev) (`@ui-sdk/react`, beta) and Streamdown. Not assistant-ui.

## ui-sdk

- Follow `.claude/skills/ui-sdk` before using ui-sdk. It is vendored (`skills-lock.json`): do not edit by hand; update via `bunx skills@latest update ui-sdk`.
- Read `node_modules/@ui-sdk/react/docs/llms.txt` first, then only the pages needed.
- `@ui-sdk/*` is pinned to an exact version; upgrade deliberately and re-run browser tests.
- Keep `@layer ui-sdk;` at the top of the global stylesheet.

## Design

- Visual tokens, surfaces, variants, and semantic rules live in root `DESIGN.md`. Workflow and copy/motion checks live in `.claude/skills/cycle-design-taste`.
- Run `bun .claude/skills/cycle-design-taste/scripts/scan-copy.mjs` whenever interface copy changes.

## Accessibility & Controls (Not Enforced by Gate)

- Every control needs an accessible name: visible text, `<label>`, `aria-label`, or `Tip` (`src/react/tip.tsx`) for icon-only buttons. Never rely on `placeholder` or `title` as a name.
- Group controls (e.g. segmented controls) must also carry a label.
- Guard `Enter` handlers with `isComposing(event)` from `@ui-sdk/core` (not `event.isComposing`, which Safari misreports on CJK IME commit).
- High-impact modes (e.g. auto-approve) require an explicit press (never activate on arrow-key highlight) and carry a warning cue.
- Dynamic lists key rows by stable id, never array index.
- Maintain 4.5:1 text contrast and 3:1 control border/focus/state contrast in both themes (except the two owner-approved exemptions in `DESIGN.md` §1.1); verify token changes in a real browser, not jsdom.
- Choice lists never show a bare "Default" or "Recommended"; name the option and suffix it ("Auto (default)").
- Form dialogs use `<form onSubmit>`, autofocus the first input, and place Cancel left of the primary action.
- Destructive confirmations focus Cancel initially and use the `destructive` button variant.

## Untrusted Content

- Agent output is untrusted: block raw HTML, external image fetches, and links outside `http:`, `https:`, and `mailto:` (with user confirmation before opening external URLs).
