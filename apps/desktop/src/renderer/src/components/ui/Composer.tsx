import {
  createContext,
  useContext,
  useState,
  type ComponentProps,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { ArrowsInSimpleIcon as ArrowsInSimple } from "@phosphor-icons/react/dist/csr/ArrowsInSimple";
import { ArrowsOutSimpleIcon as ArrowsOutSimple } from "@phosphor-icons/react/dist/csr/ArrowsOutSimple";
import { ArrowUpIcon as ArrowUp } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { CheckIcon as Check } from "@phosphor-icons/react/dist/csr/Check";
import { CircleNotchIcon as LoaderCircle } from "@phosphor-icons/react/dist/csr/CircleNotch";
import { EraserIcon as Eraser } from "@phosphor-icons/react/dist/csr/Eraser";
import { SparkleIcon as Sparkle } from "@phosphor-icons/react/dist/csr/Sparkle";
import { StopIcon as Stop } from "@phosphor-icons/react/dist/csr/Stop";
import { UploadSimpleIcon as UploadSimple } from "@phosphor-icons/react/dist/csr/UploadSimple";
import { Button, MenuItem, Textarea } from "./controls";
import { Popover } from "./Popover";
import { TooltipIconButton } from "./Tooltip";
import "./Composer.css";

interface ComposerContextValue {
  expanded: boolean;
  setExpanded: (value: boolean | ((prev: boolean) => boolean)) => void;
}

const ComposerContext = createContext<ComposerContextValue | null>(null);

export function useComposerState() {
  return useContext(ComposerContext);
}

export interface ComposerSurfaceProps extends Omit<ComponentProps<"form">, "popover"> {
  variant?: "dock" | "embedded";
  asDiv?: boolean;
  surfaceRef?: Ref<HTMLElement>;
  dropActive?: boolean;
  dropLabel?: string;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  popover?: ReactNode;
  children: ReactNode;
}

/**
 * Canonical studio composer container shared across Chat, Image, Speech, and Video.
 * Preserves exact className hooks, zero focus glare, whisper-light hovers, and
 * non-layout-shifting drop overlays.
 */
export function ComposerSurface({
  variant = "dock",
  asDiv = false,
  surfaceRef,
  dropActive = false,
  dropLabel = "Drop files to attach",
  expanded: controlledExpanded,
  onExpandedChange,
  popover,
  className = "",
  children,
  ...formProps
}: ComposerSurfaceProps) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);
  const expanded = controlledExpanded ?? uncontrolledExpanded;
  const setExpanded = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(expanded) : next;
    if (controlledExpanded === undefined) setUncontrolledExpanded(resolved);
    onExpandedChange?.(resolved);
  };

  const classes = [
    "ui-composer",
    `ui-composer--${variant}`,
    expanded ? "is-expanded" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const content = (
    <>
      {popover}
      {children}
      {dropActive ? (
        <div className="ui-composer-drop-overlay" aria-hidden="true">
          <span className="ui-composer-drop-badge">
            <UploadSimple size={14} aria-hidden="true" />
            <span>{dropLabel}</span>
          </span>
        </div>
      ) : null}
    </>
  );

  return (
    <ComposerContext.Provider value={{ expanded, setExpanded }}>
      {asDiv ? (
        <div ref={surfaceRef as Ref<HTMLDivElement>} className={classes} {...(formProps as ComponentProps<"div">)}>
          {content}
        </div>
      ) : (
        <form ref={surfaceRef as Ref<HTMLFormElement>} className={classes} {...formProps}>
          {content}
        </form>
      )}
    </ComposerContext.Provider>
  );
}

export interface ComposerEditorProps extends ComponentProps<typeof Textarea> {
  ref?: Ref<HTMLTextAreaElement>;
  wrapperClassName?: string;
}

export function ComposerEditor({
  className = "",
  wrapperClassName = "",
  autosize = true,
  ...props
}: ComposerEditorProps) {
  return (
    <div className={`ui-composer-editor-wrap ${wrapperClassName}`.trim()}>
      <Textarea
        autosize={autosize}
        className={`ui-composer-editor ${className}`.trim()}
        {...props}
      />
    </div>
  );
}

export function ComposerToolbar({
  left,
  right,
  className = "",
  ref,
}: {
  left?: ReactNode;
  right?: ReactNode;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div ref={ref} className={`ui-composer-toolbar ${className}`.trim()}>
      <div className="ui-composer-tool-group ui-composer-tool-group--left">{left}</div>
      <div className="ui-composer-tool-group ui-composer-tool-group--right">{right}</div>
    </div>
  );
}

export function ComposerDivider() {
  return <span className="ui-composer-divider" aria-hidden="true" />;
}

export function ComposerExpandButton({
  visible = true,
  className = "",
}: {
  visible?: boolean;
  className?: string;
}) {
  const ctx = useComposerState();
  if (!ctx || (!visible && !ctx.expanded)) return null;
  const label = ctx.expanded ? "Collapse editor" : "Expand editor";
  return (
    <TooltipIconButton
      className={className}
      aria-label={label}
      aria-pressed={ctx.expanded}
      tooltip={label}
      onClick={() => ctx.setExpanded((prev) => !prev)}
    >
      {ctx.expanded ? (
        <ArrowsInSimple size={14} aria-hidden="true" />
      ) : (
        <ArrowsOutSimple size={14} aria-hidden="true" />
      )}
    </TooltipIconButton>
  );
}

export function ComposerClearButton({
  visible,
  disabled = false,
  label = "Clear draft",
  onClear,
}: {
  visible: boolean;
  disabled?: boolean;
  label?: string;
  onClear: () => void;
}) {
  if (!visible) return null;
  return (
    <TooltipIconButton
      aria-label={label}
      tooltip={label}
      disabled={disabled}
      onClick={onClear}
    >
      <Eraser size={14} aria-hidden="true" />
    </TooltipIconButton>
  );
}

export function ComposerSpecPill({
  children,
  onClick,
  disabled = false,
  title,
  ariaLabel,
  tone,
  hideNarrow = false,
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  ariaLabel?: string;
  tone?: "warn" | "danger";
  hideNarrow?: boolean;
  className?: string;
}) {
  const classes = [
    "ui-composer-spec-pill",
    hideNarrow ? "ui-composer-spec-pill--hide-narrow" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        data-tone={tone}
        onClick={onClick}
      >
        {children}
      </button>
    );
  }
  return (
    <span className={classes} title={title} data-tone={tone}>
      {children}
    </span>
  );
}

export function ComposerMetric({
  id,
  children,
  title,
  tone,
  className = "",
}: {
  id?: string;
  children: ReactNode;
  title?: string;
  tone?: "warn" | "danger";
  className?: string;
}) {
  return (
    <span
      id={id}
      className={`ui-composer-metric ${className}`.trim()}
      title={title}
      data-tone={tone}
    >
      {children}
    </span>
  );
}

export interface ComposerActionButtonProps {
  mode: "submit" | "stop";
  loading?: boolean;
  disabled: boolean;
  ariaLabel: string;
  tooltip: string;
  ariaBusy?: boolean;
  ariaKeyShortcuts?: string;
  dismissTooltipOn?: string;
  className?: string;
  onStop?: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  submitIconSize?: number;
}

/**
 * Persistent single-element primary action button (Send / Generate / Stop / Busy).
 * Never unmounts or swaps element identity across idle <-> running transitions.
 */
export function ComposerActionButton({
  mode,
  loading = false,
  disabled,
  ariaLabel,
  tooltip,
  ariaBusy,
  ariaKeyShortcuts,
  dismissTooltipOn,
  className = "",
  onStop,
  buttonRef,
  submitIconSize = 20,
}: ComposerActionButtonProps) {
  const isStop = mode === "stop";
  return (
    <TooltipIconButton
      ref={buttonRef}
      type={isStop ? "button" : "submit"}
      variant="primary"
      shape="circle"
      className={`composer-submit ui-composer-submit${isStop ? " is-stop" : ""}${loading ? " is-loading" : ""}${className ? ` ${className}` : ""}`}
      disabled={disabled}
      onClick={isStop ? onStop : undefined}
      aria-busy={ariaBusy || undefined}
      aria-keyshortcuts={ariaKeyShortcuts}
      aria-label={ariaLabel}
      tooltip={tooltip}
      dismissTooltipOn={dismissTooltipOn}
    >
      {loading ? (
        <LoaderCircle className="spinner" size={16} aria-hidden="true" />
      ) : isStop ? (
        <Stop size={14} weight="fill" aria-hidden="true" />
      ) : (
        <ArrowUp size={submitIconSize} aria-hidden="true" />
      )}
    </TooltipIconButton>
  );
}

export interface QuickModifierGroup {
  label: string;
  items: readonly { label: string; value: string }[];
}

export function ComposerQuickMenu({
  label,
  title,
  subtitle,
  side = "top",
  groups,
  currentValue,
  disabled = false,
  anchor,
  open,
  onOpenChange,
  onToggle,
}: {
  label: string;
  title: string;
  subtitle?: string;
  side?: "top" | "bottom";
  groups: readonly QuickModifierGroup[];
  currentValue: string;
  disabled?: boolean;
  anchor?: RefObject<HTMLElement | null>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onToggle: (value: string) => void;
}) {
  const normalized = currentValue.toLowerCase();
  return (
    <Popover
      label={label}
      className="ui-composer-quick-menu"
      side={side}
      anchor={anchor}
      open={open}
      onOpenChange={onOpenChange}
      triggerTooltip={label}
      trigger={
        <Button
          variant="ghost"
          className="ui-icon-button"
          aria-label={label}
          disabled={disabled}
        >
          <Sparkle size={16} aria-hidden="true" />
        </Button>
      }
    >
      <div className="ui-composer-quick-header">
        <strong>{title}</strong>
        {subtitle ? <span>{subtitle}</span> : null}
      </div>
      {groups.map((group) => (
        <div className="ui-composer-quick-group" key={group.label}>
          <span className="ui-composer-quick-group-label">{group.label}</span>
          <div className="ui-composer-quick-chips">
            {group.items.map((item) => {
              const applied = normalized.includes(item.value.toLowerCase());
              return (
                <button
                  key={item.label}
                  type="button"
                  className="ui-composer-quick-chip"
                  aria-pressed={applied}
                  data-applied={applied || undefined}
                  onClick={() => onToggle(item.value)}
                >
                  {applied ? <Check size={12} weight="bold" aria-hidden="true" /> : null}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </Popover>
  );
}

export interface ComposerPopoverItem {
  key: string;
  label: string;
  description: string;
  onSelect: () => void;
}

export function ComposerPopoverList({
  ariaLabel,
  heading,
  items,
  activeIndex,
}: {
  ariaLabel: string;
  heading: string;
  items: readonly ComposerPopoverItem[];
  activeIndex: number;
}) {
  if (!items.length) return null;
  return (
    <div className="ui-composer-popover-list" role="listbox" aria-label={ariaLabel}>
      <div className="ui-composer-popover-header">
        <span>{heading}</span>
        <span>{items.length}</span>
      </div>
      <div className="ui-composer-popover-items">
        {items.map((item, idx) => (
          <MenuItem
            key={item.key}
            role="option"
            aria-selected={idx === activeIndex}
            className={`slash-command-item${idx === activeIndex ? " is-active" : ""}`}
            onMouseDown={(event) => {
              event.preventDefault();
              item.onSelect();
            }}
          >
            <span className="slash-command-name">{item.label}</span>
            <span className="slash-command-desc">{item.description}</span>
          </MenuItem>
        ))}
      </div>
      <div className="ui-composer-popover-footer" aria-hidden="true">
        <span><span className="ui-composer-kbd">↑↓</span> navigate</span>
        <span><span className="ui-composer-kbd">↵</span> apply</span>
        <span><span className="ui-composer-kbd">Esc</span> dismiss</span>
      </div>
    </div>
  );
}

/** Toggles a modifier phrase cleanly in/out of a prompt with neat comma hygiene. */
export function togglePromptModifier(current: string, modifier: string): string {
  const escaped = modifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const removeRegex = new RegExp(`(?:,\\s*|\\s+)?\\b${escaped}\\b(?:\\s*,)?`, "i");
  if (new RegExp(`\\b${escaped}\\b`, "i").test(current)) {
    return current
      .replace(removeRegex, (match) => (match.startsWith(",") && match.endsWith(",") ? "," : ""))
      .replace(/\s*,\s*,\s*/g, ", ")
      .replace(/^\s*,\s*|\s*,\s*$/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
  }
  const trimmed = current.trim();
  if (!trimmed) return modifier;
  const sep = /[,;.!?]$/.test(trimmed) ? " " : ", ";
  return `${trimmed}${sep}${modifier}`;
}
