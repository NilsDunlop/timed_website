import { useId, useLayoutEffect, useRef, useState } from "react";

import type { components } from "../lib/api/dataserver-schema";
import { fieldSiteId } from "../lib/fieldPath";

type Field = components["schemas"]["FieldSummary"];

type Props = {
  fields: readonly Field[];
  value: string;
  label: string;
  pane: string;
  well: string;
  disabled: boolean;
  onChange: (path: string) => void;
};

function spatialOptions(fields: readonly Field[]) {
  const occupied = new Set<string>();
  const options = [];
  for (const field of fields) {
    const { site_number: site, x_um: x, y_um: y } = field;
    if (site == null || x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
    const column = 2 + Math.sign(x);
    const row = 2 - Math.sign(y);
    const slot = `${row}/${column}`;
    if (occupied.has(slot)) return null;
    occupied.add(slot);
    const vertical = row === 1 ? "upper" : row === 3 ? "lower" : "";
    const horizontal = column === 1 ? "left" : column === 3 ? "right" : "";
    const position = [vertical, horizontal].filter(Boolean).join(" ") || "centre";
    options.push({ site, path: field.path, row, column, position });
  }
  return options.sort((a, b) => a.site - b.site);
}

function SpatialSitePicker({ options, value, pane, well, disabled, onChange }: {
  options: NonNullable<ReturnType<typeof spatialOptions>>;
} & Pick<Props, "value" | "pane" | "well" | "disabled" | "onChange">) {
  const popoverId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const selected = options.find((option) => option.path === value);
  const title = selected ? `Site ${selected.site}` : "Choose site";
  const context = `pane ${pane}, well ${well}`;

  useLayoutEffect(() => {
    const button = trigger.current;
    const popup = popover.current;
    if (!open || !button || !popup) return;
    if (disabled) {
      popup.hidePopover();
      return;
    }

    const viewport = window.visualViewport;
    function position() {
      if (!button || !popup || !popup.matches(":popover-open")) return;
      const zoom = popup.currentCSSZoom || 1;
      const edge = 8;
      const gap = 6;
      const left = (viewport?.offsetLeft ?? 0) + edge;
      const top = (viewport?.offsetTop ?? 0) + edge;
      const widthLimit = (viewport?.width ?? window.innerWidth) - 2 * edge;
      const heightLimit = (viewport?.height ?? window.innerHeight) - 2 * edge;
      popup.style.maxInlineSize = `${widthLimit / zoom}px`;
      popup.style.maxBlockSize = `${heightLimit / zoom}px`;
      const anchor = button.getBoundingClientRect();
      const { width, height } = popup.getBoundingClientRect();
      const below = anchor.bottom + gap;
      const above = anchor.top - gap - height;
      const bottom = top + heightLimit;
      const y = below + height <= bottom ? below : above >= top ? above : bottom - height;
      popup.style.left = `${Math.max(left, Math.min(anchor.left, left + widthLimit - width)) / zoom}px`;
      popup.style.top = `${Math.max(top, y) / zoom}px`;
    }
    position();
    const checked = popup.querySelector<HTMLInputElement>("input:checked");
    (checked ?? popup.querySelector<HTMLInputElement>("input"))?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(popup);
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    viewport?.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
      viewport?.removeEventListener("resize", position);
    };
  }, [open, disabled]);

  function closeAndReturnFocus() {
    popover.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="secondary site-trigger"
        popoverTarget={popoverId}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={popoverId}
        aria-label={`${title}, ${context}`}
        disabled={disabled}
      >
        {title}
        <span className="site-chevron" aria-hidden="true" />
      </button>
      <div
        ref={popover}
        id={popoverId}
        className="site-popover"
        popover="auto"
        role="dialog"
        aria-label={`Choose a site for ${context}`}
        onToggle={(event) => setOpen(event.newState === "open")}
        onBlur={(event) => {
          if (
            event.relatedTarget && event.relatedTarget !== trigger.current &&
            !event.currentTarget.contains(event.relatedTarget)
          ) {
            event.currentTarget.hidePopover();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === "Escape") {
            event.preventDefault();
            closeAndReturnFocus();
          }
        }}
      >
        <fieldset className="site-picker" disabled={disabled}>
          <legend>Sites · {well}</legend>
          <div className="site-map">
            {options.map(({ site, path, row, column, position }) => (
              <label className="site-option" key={path} style={{ gridRow: row, gridColumn: column }}>
                <input
                  type="radio"
                  name={popoverId}
                  aria-label={`Site ${site}, ${position}`}
                  value={path}
                  checked={path === value}
                  onChange={() => onChange(path)}
                  onClick={(event) => {
                    if (event.detail > 0) closeAndReturnFocus();
                  }}
                />
                <span aria-hidden="true">{site}</span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>
    </>
  );
}

export default function SiteSelector({ fields, value, label, pane, well, disabled, onChange }: Props) {
  const options = spatialOptions(fields);
  return options?.length ? (
    <SpatialSitePicker options={options} value={value} pane={pane} well={well} disabled={disabled} onChange={onChange} />
  ) : (
    <select
      className="site-list"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    >
      {fields.map((field) => {
        const site = fieldSiteId(field);
        return (
          <option key={field.path} value={field.path}>
            {site == null ? field.path : `Site ${site}`}
            {field.acquisition == null ? "" : ` · acquisition ${field.acquisition}`}
          </option>
        );
      })}
    </select>
  );
}
