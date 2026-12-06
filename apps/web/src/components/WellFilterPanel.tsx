import type { ReactNode } from "react";

type Props = {
  title: string;
  eyebrow?: string;
  onClear?: () => void;
  children: ReactNode;
};

export default function WellFilterPanel({ title, eyebrow, onClear, children }: Props) {
  return (
    <section className="metadata-filter-panel stack" aria-label="Well filters">
      <div className="section-heading">
        <div>
          {eyebrow && <p className="eyebrow">{eyebrow}</p>}
          <h3>{title}</h3>
        </div>
        {onClear && (
          <button type="button" className="text-button" onClick={onClear}>
            Clear filters
          </button>
        )}
      </div>
      {children}
    </section>
  );
}
