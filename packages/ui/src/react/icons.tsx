import type { ReactNode, SVGProps } from "react";

export type IconProps = { size?: number } & Omit<
  SVGProps<SVGSVGElement>,
  "children" | "width" | "height" | "viewBox" | "aria-hidden" | "focusable"
>;

const SVG_ATTRS = {
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": "true",
  focusable: "false",
} as const;

const Svg = ({ size, children, ...rest }: IconProps & { children: ReactNode }) => (
  <svg width={size} height={size} {...SVG_ATTRS} aria-hidden="true" {...rest}>
    {children}
  </svg>
);

const dot = (cx: number, cy: number, r = 0.99, key?: number) => (
  <circle key={key} cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />
);
const rect = (x: number, y: number, w: number, h: number, rx: number, key?: number) => (
  <rect key={key} x={x} y={y} width={w} height={h} rx={rx} />
);
const circ = (cx: number, cy: number, r: number, key?: number) => (
  <circle key={key} cx={cx} cy={cy} r={r} />
);
const icon =
  (d?: string, extra?: ReactNode, transform?: string) =>
  ({ size = 16, ...rest }: IconProps) => (
    <Svg size={size} {...rest}>
      <g transform={transform}>
        {d ? <path d={d} /> : null}
        {extra}
      </g>
    </Svg>
  );

export const StopIcon = icon(
  undefined,
  <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" />,
);
export const ChevronDownIcon = icon("M5.875 3.75L10.125 8L5.875 12.25", null, "rotate(90 8 8)");
export const ChevronUpIcon = icon("M5.875 3.75L10.125 8L5.875 12.25", null, "rotate(-90 8 8)");
export const LaptopIcon = icon("M1.75 12.25H14.25", rect(3.25, 3.25, 9.5, 6.5, 1.2));
export const ServerIcon = icon(undefined, [
  rect(2.25, 2.25, 11.5, 4.5, 1.2, 0),
  rect(2.25, 9.25, 11.5, 4.5, 1.2, 1),
  dot(5, 4.5, 0.99, 2),
  dot(5, 11.5, 0.99, 3),
]);
export const SendIcon = icon("M2.75 8H13.25M8.5 3.25L13.25 8L8.5 12.75", null, "rotate(-90 8 8)");
export const PlusIcon = icon("M8 2.75V13.25M2.75 8H13.25");
export const MinusIcon = icon("M2.75 8H13.25");
export const MoreIcon = icon(
  undefined,
  [3.25, 8, 12.75].map((x, i) => dot(x, 8, 0.99, i)),
);
export const PinIcon = icon(
  "M5.726 2.25H10.274C10.661 2.25 10.873 2.702 10.625 3L10 3.75V6.96C10 7.148 10.066 7.329 10.185 7.473L11.407 8.938C11.841 9.459 11.47 10.25 10.792 10.25H5.208C4.53 10.25 4.159 9.459 4.593 8.938L5.815 7.473C5.934 7.329 6 7.148 6 6.96V3.75L5.375 3C5.127 2.702 5.339 2.25 5.726 2.25ZM8 10.25V14.25",
);
export const UnpinIcon = icon(
  "M7.025 10.25H5.208C4.53 10.25 4.159 9.459 4.593 8.938L4.963 8.494M5.661 2.254C5.682 2.252 5.704 2.25 5.726 2.25H10.274C10.661 2.25 10.873 2.702 10.625 3L10 3.75V6.96C10 7.148 10.066 7.329 10.185 7.473L10.897 8.327M8 11.225V14.25M2.75 2.75L13.25 13.25",
);
export const SettingsIcon = icon(
  "M2.25 4.75H7.75M11.75 4.75H13.75M2.25 11.25H4.25M8.25 11.25H13.75",
  [circ(9.75, 4.75, 2, 0), circ(6.25, 11.25, 2, 1)],
);
export const ChevronRightIcon = icon("M5.875 3.75L10.125 8L5.875 12.25");
export const ChevronLeftIcon = icon("M10.125 3.75L5.875 8L10.125 12.25");
export const CheckIcon = icon("M2.75 8.5L6.25 12L13.25 4.5");
export const ArrowDownIcon = icon(
  "M2.75 8H13.25M8.5 3.25L13.25 8L8.5 12.75",
  null,
  "rotate(90 8 8)",
);
export const CopyIcon = icon(
  "M3.5 10.75H2.875C2.53 10.75 2.25 10.47 2.25 10.125V4.25C2.25 3.145 3.145 2.25 4.25 2.25H10.125C10.47 2.25 10.75 2.53 10.75 2.875V3.5",
  rect(5.25, 5.25, 8.5, 8.5, 2),
);
export const CloseIcon = icon("M3.75 3.75L12.25 12.25M12.25 3.75L3.75 12.25");
export const MessageIcon = icon(
  "M4.25 3H11.75C12.855 3 13.75 3.895 13.75 5V9.25C13.75 10.355 12.855 11.25 11.75 11.25H7.25L4.25 13.75V11.25H3.25C2.698 11.25 2.25 10.802 2.25 10.25V5C2.25 3.895 3.145 3 4.25 3Z",
);
export const SearchIcon = icon("M10.375 10.375L13.75 13.75", circ(7, 7, 4.75));
export const WarningIcon = icon(
  "M9.311 4.36L13.012 11.022C13.567 12.021 12.844 13.25 11.701 13.25H4.299C3.156 13.25 2.433 12.021 2.988 11.022L6.689 4.36C7.26 3.332 8.74 3.332 9.311 4.36ZM8 6.25V8.75",
  dot(8, 10.9),
);
export const ErrorCircleIcon = icon("M8 5.25V8.75", [circ(8, 8, 6, 0), dot(8, 11.15, 0.99, 1)]);
export const SidebarIcon = icon("M6 2.75V13.25", rect(2.25, 2.75, 11.5, 10.5, 2));
export const OverviewIcon = icon("M2.25 7H13.75M7.5 7V13.25", rect(2.25, 2.75, 11.5, 10.5, 2));
export const PanelIcon = icon("M10 2.75V13.25", rect(2.25, 2.75, 11.5, 10.5, 2));
export const DownloadIcon = icon(
  "M8 2.25V9.25M4.75 6L8 9.25L11.25 6M2.5 10.5V12C2.5 12.828 3.172 13.5 4 13.5H12C12.828 13.5 13.5 12.828 13.5 12V10.5",
);
export const AttachIcon = icon(
  "M5.5 4.75V11.25A2.5 2.5 0 0 0 10.5 11.25V3.5A1.25 1.25 0 0 0 8 3.5V9.75",
  null,
  "rotate(45 8 8)",
);
export const PlugIcon = icon("M4 5.5H12V8A4 4 0 0 1 4 8ZM6 2V5.5M10 2V5.5M8 12V14.25");
export const ShieldIcon = icon(
  "M8 2.25L13 4.25V7.75C13 10.75 10.85 12.95 8 13.75C5.15 12.95 3 10.75 3 7.75V4.25Z",
);
export const ShieldAlertIcon = icon(
  "M8 2.25L13 4.25V7.75C13 10.75 10.85 12.95 8 13.75C5.15 12.95 3 10.75 3 7.75V4.25ZM8 5.75V8.5",
  dot(8, 10.75, 0.9),
);
export const FolderIcon = icon(
  "M2.25 4.75C2.25 3.922 2.922 3.25 3.75 3.25H6.25L7.75 4.75H12.25C13.078 4.75 13.75 5.422 13.75 6.25V11.25C13.75 12.078 13.078 12.75 12.25 12.75H3.75C2.922 12.75 2.25 12.078 2.25 11.25Z",
);
export const FileIcon = icon(
  "M9.25 2.25H5C4.172 2.25 3.5 2.922 3.5 3.75V12.25C3.5 13.078 4.172 13.75 5 13.75H11C11.828 13.75 12.5 13.078 12.5 12.25V5.5ZM9.25 2.25V5.5H12.5",
);
export const RefreshIcon = icon(
  "M13.25 8A5.25 5.25 0 0 1 3.9 11.25M2.75 8A5.25 5.25 0 0 1 12.1 4.75M12.5 2.25V4.75H10M3.5 13.75V11.25H6",
);
export const DiffIcon = icon(
  "M4.5 5.75V9.5C4.5 10.605 5.395 11.5 6.5 11.5H8.5M7 10L8.5 11.5L7 13M11.5 10.25V6.5C11.5 5.395 10.605 4.5 9.5 4.5H7.5M9 6L7.5 4.5L9 3",
  [circ(4.5, 4, 1.75, 0), circ(11.5, 12, 1.75, 1)],
);
export const GlobeIcon = icon(
  "M2.5 8H13.5M8 2.5C6.5 4.2 5.75 6 5.75 8C5.75 10 6.5 11.8 8 13.5M8 2.5C9.5 4.2 10.25 6 10.25 8C10.25 10 9.5 11.8 8 13.5",
  circ(8, 8, 5.5),
);
export const TerminalIcon = icon(
  "M4.75 6.25L6.75 8L4.75 9.75M8.25 10H11.25",
  rect(1.75, 2.75, 12.5, 10.5, 2),
);
export const PlayIcon = icon(
  "M6.537 3.728L11.924 7.156C12.542 7.549 12.542 8.451 11.924 8.844L6.537 12.272C5.871 12.696 5 12.217 5 11.428V4.572C5 3.783 5.871 3.304 6.537 3.728Z",
);
export const FlaskIcon = icon(
  "M6.25 2V6.264C6.25 6.419 6.214 6.572 6.144 6.711L3.474 12.053C3.141 12.718 3.625 13.5 4.368 13.5H11.632C12.375 13.5 12.859 12.718 12.526 12.053L9.856 6.711C9.786 6.572 9.75 6.419 9.75 6.264V2M5 2H11M4.375 10.25H11.625",
);
export const HammerIcon = icon(
  "M7.937 2.757L13.243 8.063C13.633 8.453 13.633 9.087 13.243 9.477L12.357 10.363C11.967 10.753 11.333 10.753 10.943 10.363L5.637 5.057C5.247 4.667 5.247 4.033 5.637 3.643L6.523 2.757C6.913 2.367 7.547 2.367 7.937 2.757ZM8.29 7.71L2.1 13.9",
);
export const DatabaseIcon = icon(
  "M2.5 4C2.5 2.9 5 2 8 2C11 2 13.5 2.9 13.5 4V12C13.5 13.1 11 14 8 14C5 14 2.5 13.1 2.5 12ZM2.5 4C2.5 5.1 5 6 8 6C11 6 13.5 5.1 13.5 4M2.5 8C2.5 9.1 5 10 8 10C11 10 13.5 9.1 13.5 8",
);
export const TrashIcon = icon(
  "M3.5 4.25L4.105 11.907C4.187 12.948 5.055 13.75 6.098 13.75H9.902C10.945 13.75 11.813 12.948 11.895 11.907L12.5 4.25M2.25 4.25H13.75M6 4.25V3.25C6 2.698 6.448 2.25 7 2.25H9C9.552 2.25 10 2.698 10 3.25V4.25M6.75 7V11M9.25 7V11",
);
export const KanbanIcon = icon(
  "M6.25 2.75V13.25M9.75 2.75V13.25",
  rect(2.25, 2.75, 11.5, 10.5, 1.5),
);
export const ConsoleIcon = icon("M5 6L7 7.5L5 9M8.5 10H11", rect(2.25, 2.75, 11.5, 10.5, 1.5));
export const TimelineIcon = icon("M4 5.75V10.25M7.5 4.25H13.25M7.5 8H11.75M7.5 11.75H13.25", [
  circ(4, 4.25, 1.25, 0),
  circ(4, 11.75, 1.25, 1),
]);
export const ExpandIcon = icon(
  "M9.5 2.75H13.25V6.5M13.25 2.75L9.25 6.75M6.5 13.25H2.75V9.5M2.75 13.25L6.75 9.25",
);
export const DraftIcon = icon("M10.5 2.5l3 3-7.5 7.5H3v-3z");
export const UnfoldIcon = icon("M5 5.5L8 2.75L11 5.5M5 10.5L8 13.25L11 10.5");
export const FoldIcon = icon("M5 2.75L8 5.5L11 2.75M5 13.25L8 10.5L11 13.25");
export const WrapIcon = icon(
  "M2.75 4H13.25M2.75 8H11.25C12.355 8 13.25 8.895 13.25 10C13.25 11.105 12.355 12 11.25 12H8.75M10.25 10.5L8.75 12L10.25 13.5M2.75 12H5.75",
);
export const BugIcon = icon(
  "M6.25 5.25V4.5C6.25 3.534 7.034 2.75 8 2.75C8.966 2.75 9.75 3.534 9.75 4.5V5.25M2.5 8.5H5M11 8.5H13.5M3.25 5.5L5.15 6.75M12.75 5.5L10.85 6.75M3.25 11.75L5.15 10.5M12.75 11.75L10.85 10.5",
  rect(5, 5.25, 6, 7.5, 3),
);
export const SubtaskIcon = icon(
  "M4 3.25V8.5C4 9.605 4.895 10.5 6 10.5H12.25M9.5 7.75L12.25 10.5L9.5 13.25",
);
export const UndoCardIcon = icon(
  "M6.5 4.25L3.5 7.25L6.5 10.25M3.75 7.25H9.75C11.407 7.25 12.75 8.593 12.75 10.25V12.25",
);
export const AdvanceCardIcon = icon("M3 8H12.75M8.75 4L12.75 8L8.75 12");

export const PriorityIcon = ({
  level,
  size = 14,
  ...rest
}: IconProps & { level: "urgent" | "high" | "medium" | "low" }) => {
  const bars = level === "high" ? 3 : level === "medium" ? 2 : 1;
  return (
    <Svg size={size} {...rest}>
      {level === "urgent" ? (
        <g>
          <rect
            x="2.25"
            y="2.25"
            width="11.5"
            height="11.5"
            rx="2.5"
            fill="currentColor"
            fillOpacity={0.16}
          />
          <path d="M8 5.25V8.5" />
          {dot(8, 11, 0.95)}
        </g>
      ) : (
        <g fill="currentColor" stroke="none">
          {[
            [2.25, 9, 4.5, 1],
            [6.75, 6, 7.5, bars >= 2 ? 1 : 0.24],
            [11.25, 3, 10.5, bars >= 3 ? 1 : 0.24],
          ].map(([x, y, h, opacity]) => (
            <rect key={x} x={x} y={y} width="2.5" height={h} rx="0.9" opacity={opacity} />
          ))}
        </g>
      )}
    </Svg>
  );
};

export const ProgressRingIcon = ({
  done,
  total,
  size = 14,
  ...rest
}: IconProps & { done: number; total: number }) => {
  const len = 2 * Math.PI * 5;
  const dash = `${len * (total > 0 ? Math.min(1, done / total) : 0)} ${len}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <circle data-part="track" cx={7} cy={7} r={5} fill="none" strokeWidth={2} />
      <circle
        data-part="value"
        cx={7}
        cy={7}
        r={5}
        fill="none"
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={dash}
        transform="rotate(-90 7 7)"
      />
    </svg>
  );
};
