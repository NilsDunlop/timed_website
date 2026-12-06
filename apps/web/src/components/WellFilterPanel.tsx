import type { ReactNode } from "react";

type Props = {
  title: string;
  eyebrow?: string;
  status?: ReactNode;
  onClear?: () => void;
  className?: string;
  children: ReactNode;
};

export default function WellFilterPanel({ title, eyebrow, status, onClear, className, children }: Props) {
  return (
    <section
      className={["metadata-filter-panel stack", className].filter(Boolean).join(" ")}
      aria-label="Well filters"
    >
      <div className="section-heading">
        <div>
          {eyebrow && <p className="eyebrow">{eyebrow}</p>}
          <h3>{title}</h3>
          {status}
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
