import { isComposing } from "@ui-sdk/core";
import {
  Menu,
  MenuContent,
  MenuGroupLabel,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { useId, useMemo, useRef, useState } from "react";
import type { GitBranches, WorktreeSummary } from "../api.ts";
import { type BlankConversation, type BlankWorktree, blankWorktreeOf } from "../store/index.ts";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, SearchIcon } from "./icons.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

export const matchingBranches = (branches: readonly string[], query: string): string[] => {
  const needle = query.trim().toLowerCase();
  return needle === "" ? [...branches] : branches.filter((b) => b.toLowerCase().includes(needle));
};

export function WorktreePicker({
  blank,
  agentId,
  disabled,
}: {
  blank: BlankConversation;
  agentId: string | undefined;
  disabled: boolean;
}) {
  const store = useAppStore();
  const { t } = useI18n();
  const offered = useAppState((s) => JSON.stringify(blankWorktreeOf(s, blank, agentId) ?? null));
  const offer = useMemo(() => JSON.parse(offered) as BlankWorktree | null, [offered]) ?? undefined;
  if (offer === undefined) return null;
  const current = offer.branches.current;
  const shown = offer.on ? (offer.base ?? current) : (current ?? offer.base);
  return (
    <>
      <BranchMenu
        branches={offer.branches}
        value={shown}
        worktreeOn={offer.on}
        disabled={disabled}
        onPick={(branch) => {
          if (!offer.on && branch === current) return;
          store.chooseBlankWorktree({ on: true, base: branch });
        }}
      />
      <button
        type="button"
        role="switch"
        aria-checked={offer.on}
        data-slot="button"
        data-variant="ghost"
        data-kind="blank-worktree"
        data-unset={!offer.on || undefined}
        disabled={disabled}
        onClick={() => store.chooseBlankWorktree({ on: !offer.on })}
      >
        <span data-slot="blank-agent-name">{t("blank.worktree")}</span>
        {offer.on ? <CheckIcon size={13} aria-hidden="true" /> : null}
      </button>
    </>
  );
}

function BranchMenu({
  branches,
  value,
  worktreeOn,
  disabled,
  onPick,
}: {
  branches: GitBranches;
  value: string | undefined;
  worktreeOn: boolean;
  disabled: boolean;
  onPick: (branch: string) => void;
}) {
  const { t } = useI18n();
  const headingId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const all = [
    ...(branches.defaultBranch !== undefined && !branches.branches.includes(branches.defaultBranch)
      ? [branches.defaultBranch]
      : []),
    ...branches.branches,
  ];
  const found = matchingBranches(all, query);
  return (
    <Menu
      modal={false}
      onOpenChange={(open) => {
        if (!open) setQuery("");
        else setTimeout(() => search.current?.focus(), 30);
      }}
    >
      <Tip label={t("blank.branch.tip", { branch: value ?? "" })}>
        <MenuTrigger
          ref={trigger}
          data-variant="ghost"
          data-kind="blank-branch"
          aria-label={t("blank.branch.label", { branch: value ?? t("blank.branch.none") })}
          disabled={disabled}
        >
          <span data-slot="blank-branch-name">{value ?? t("blank.branch.none")}</span>
        </MenuTrigger>
      </Tip>
      <MenuContent
        align="start"
        sideOffset={6}
        collisionPadding={12}
        finalFocus={() => trigger.current}
        aria-labelledby={headingId}
        data-kind="setting"
      >
        <label data-slot="branch-search">
          <SearchIcon size={14} aria-hidden="true" />
          <input
            ref={search}
            value={query}
            placeholder={t("blank.branch.search")}
            aria-label={t("blank.branch.search")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") return;
              event.stopPropagation();
              const items = (selector: string) =>
                event.currentTarget
                  .closest('[role="menu"]')
                  ?.querySelectorAll<HTMLElement>(selector);
              if (event.key === "ArrowDown") {
                event.preventDefault();
                items('[role="menuitemradio"]')?.[0]?.focus();
              } else if (event.key === "Enter" && !isComposing(event)) {
                event.preventDefault();
                items('[role="menuitemradio"]')?.[0]?.click();
              }
            }}
          />
        </label>
        <MenuRadioGroup
          value={value ?? ""}
          onValueChange={(next) => {
            if (typeof next === "string") onPick(next);
          }}
        >
          <MenuGroupLabel id={headingId}>{t("blank.branch.heading")}</MenuGroupLabel>
          {found.map((branch) => (
            <MenuRadioItem key={branch} value={branch} label={branch} closeOnSelect>
              <span data-slot="option-name">{branch}</span>
              {branch === branches.current ? (
                <span data-slot="branch-note">{t("blank.branch.current")}</span>
              ) : null}
              <MenuItemIndicator>
                <CheckIcon size={13} />
              </MenuItemIndicator>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {found.length === 0 ? <p data-slot="branch-empty">{t("blank.branch.empty")}</p> : null}
        {!worktreeOn && found.length > 0 ? (
          <p data-slot="branch-empty">{t("blank.branch.turnsOn")}</p>
        ) : null}
      </MenuContent>
    </Menu>
  );
}

export function WorktreeSetupNotice({ worktree }: { worktree: WorktreeSummary | undefined }) {
  const { t } = useI18n();
  if (worktree?.setupFailed === undefined) return null;
  return (
    <div data-slot="session-worktree-setup" role="status">
      <p>{t("session.worktree.setupFailed")}</p>
      <pre>{worktree.setupFailed}</pre>
    </div>
  );
}
