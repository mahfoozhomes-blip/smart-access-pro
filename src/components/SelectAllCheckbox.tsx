import { useEffect, useRef } from 'react';

/**
 * Header checkbox for a multi-select list. Shows the mixed state when only some
 * rows are selected; the native `indeterminate` flag can only be set via a ref.
 */
export function SelectAllCheckbox({
  checked,
  indeterminate,
  onChange,
  label,
}: {
  checked: boolean;
  indeterminate: boolean;
  onChange: () => void;
  label: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      onChange={onChange}
      aria-label={label}
      title={label}
      className="h-4 w-4 cursor-pointer rounded border-navy-300 accent-brand-600"
    />
  );
}
