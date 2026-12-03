import { useEffect, useId, useRef } from "react";

export type PickerRow = {
  key: string;
  name: string;
  hint?: string;
  description: string;
  group?: string;
  kind?: string;
};

export type PickerMenuProps = {
  id: string;
  label: string;
  rows: readonly PickerRow[];
  active: number;
  onPick: (index: number) => void;
  onHover: (index: number) => void;
};

export const optionId = (id: string, index: number): string => `${id}-${index}`;

const runsOf = (rows: readonly PickerRow[]) => {
  const runs: { group: string | undefined; rows: { row: PickerRow; index: number }[] }[] = [];
  rows.forEach((row, index) => {
    const last = runs.at(-1);
    if (last !== undefined && last.group === row.group) last.rows.push({ row, index });
    else runs.push({ group: row.group, rows: [{ row, index }] });
  });
  return runs;
};

export function PickerMenu({ id, label, rows, active, onPick, onHover }: PickerMenuProps) {
  const list = useRef<HTMLDivElement>(null);
  const headingId = useId();
  useEffect(() => {
    list.current?.ownerDocument
      .getElementById(optionId(id, active))
      ?.scrollIntoView?.({ block: "nearest" });
  }, [active, id]);
  const option = (row: PickerRow, index: number) => (
    <div
      key={row.key}
      id={optionId(id, index)}
      role="option"
      tabIndex={-1}
      aria-selected={index === active}
      data-active={index === active || undefined}
      data-kind={row.kind}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onPick(index)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onPick(index);
      }}
      onMouseMove={() => onHover(index)}
    >
      <span data-slot="picker-name">{row.name}</span>
      {row.hint !== undefined ? <span data-slot="picker-hint">{row.hint}</span> : null}
      <span data-slot="picker-description">{row.description}</span>
    </div>
  );
  return (
    <div data-slot="picker" id={id} role="listbox" aria-label={label} ref={list}>
      {runsOf(rows).map((run, at) =>
        run.group === undefined ? (
          run.rows.map(({ row, index }) => option(row, index))
        ) : (
          <fieldset
            key={`group-${run.group}`}
            data-slot="picker-group"
            aria-labelledby={`${headingId}-${at}`}
          >
            <div data-slot="picker-group-label" id={`${headingId}-${at}`} role="presentation">
              {run.group}
            </div>
            {run.rows.map(({ row, index }) => option(row, index))}
          </fieldset>
        ),
      )}
    </div>
  );
}
