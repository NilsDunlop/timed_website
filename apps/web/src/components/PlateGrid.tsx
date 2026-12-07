import type { CSSProperties, ReactNode } from "react";

import { canonicalWellAddress } from "../lib/plateMetadata";

export type PlateGridMarker = {
  label: string;
  color?: string;
};

export type PlateGridWell = {
  id: string;
  row: string;
  column: string;
  color?: string;
  badge?: ReactNode;
  markers?: readonly PlateGridMarker[];
  selected?: boolean;
  inspected?: boolean;
  address?: string;
  hasImages?: boolean;
  matches?: boolean;
  control?: boolean;
  highlighted?: boolean;
  dimmed?: boolean;
  disabled?: boolean;
  title?: string;
};

type Props = {
  rows: readonly string[];
  columns: readonly string[];
  wells: ReadonlyMap<string, PlateGridWell>;
  onSelect: (well: PlateGridWell) => void;
  ariaLabel?: string;
  density?: "default" | "compact";
  physicalLayout?: boolean;
};

export function plateGridKey(row: string, column: string): string {
  return row + "\u0000" + column;
}

export default function PlateGrid({
  rows,
  columns,
  wells,
  onSelect,
  ariaLabel = "Plate wells",
  density = "default",
  physicalLayout = false,
}: Props) {
  const compact = density === "compact";
  const gridClass = "well-grid" + (compact ? " well-grid-compact" : "")
    + (physicalLayout ? " well-grid-physical" : "");
  return (
    <div
      className={gridClass}
      role="grid"
      aria-label={ariaLabel}
      tabIndex={physicalLayout ? 0 : undefined}
      style={{
        gridTemplateColumns:
          (compact ? "minmax(1.1rem, auto) repeat(" : "minmax(2.5rem, auto) repeat(") +
          String(columns.length) +
          (compact ? ", minmax(0.65rem, 1fr))" : ", minmax(3rem, 1fr))"),
      }}
    >
      <span className="well-grid-corner" aria-hidden="true" />
      {columns.map((column) => (
        <strong key={column} className="well-label" data-plate-column={column}>
          {column}
        </strong>
      ))}
      {rows.flatMap((row) => [
        <strong key={"row-" + row} className="well-label well-row-label" data-plate-row={row}>
          {row}
        </strong>,
        ...columns.map((column) => {
          const key = plateGridKey(row, column);
          const well = wells.get(key);
          const label = row + column;
          if (!well) {
            const address = canonicalWellAddress(label) ?? label;
            return (
              <span
                key={key}
                className="well missing"
                aria-label={"Well " + (physicalLayout ? address : label) + " absent"}
                data-empty-well={address}
              >
                {physicalLayout ? null : "\u2014"}
              </span>
            );
          }
          const classes = [
            "well",
            well.selected ? "selected" : "",
            well.inspected ? "well-inspected" : "",
            well.hasImages === false ? "well-annotation-only" : "",
            well.control ? "well-control" : "",
            well.highlighted ? "well-highlighted" : "",
            well.dimmed ? "well-dimmed" : "",
          ]
            .filter(Boolean)
            .join(" ");
          const description = [
            well.inspected ? "Inspected well" : "",
            well.address && well.selected ? "In comparison tray" : "",
            well.hasImages === false ? "No images available" : "",
          ].filter(Boolean).join(". ");
          return (
            <button
              type="button"
              key={key}
              className={classes}
              style={
                well.color
                  ? ({ "--well-color": well.color } as CSSProperties)
                  : undefined
              }
              disabled={Boolean(well.disabled)}
              aria-label={"Well " + label}
              aria-pressed={Boolean(well.selected)}
              aria-description={description || undefined}
              data-well={well.address}
              data-has-images={well.hasImages}
              data-matches={well.matches}
              title={well.title}
              onClick={() => onSelect(well)}
            >
              <span className="well-address">{label}</span>
              {well.hasImages === false && (
                <span className="well-no-image" aria-hidden="true">○</span>
              )}
              {well.badge != null && (
                <span className="well-badge">{well.badge}</span>
              )}
              {well.markers && well.markers.length > 0 && (
                <span className="well-markers" aria-hidden="true">
                  {well.markers.map((marker, index) => (
                    <i
                      key={marker.label + String(index)}
                      title={marker.label}
                      style={
                        marker.color
                          ? ({
                              "--well-marker-color": marker.color,
                            } as CSSProperties)
                          : undefined
                      }
                    />
                  ))}
                </span>
              )}
            </button>
          );
        }),
      ])}
    </div>
  );
}
