import React, { useCallback, useEffect, useRef, useState } from 'react';

export interface NumericInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> {
  value: number;
  min?: number;
  max?: number;
  fallback?: number;
  integer?: boolean;
  onValueChange: (value: number) => void;
}

export const NumericInput: React.FC<NumericInputProps> = ({
  value,
  min = -Infinity,
  max = Infinity,
  fallback,
  integer = false,
  onValueChange,
  onBlur,
  onKeyDown,
  ...rest
}) => {
  const [text, setText] = useState<string>(() => String(value));
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (document.activeElement !== inputRef.current) {
      setText(String(value));
    }
  }, [value]);

  const clampAndNormalize = useCallback(
    (num: number): number => {
      const normalized = integer ? Math.round(num) : num;
      return Math.max(min, Math.min(max, normalized));
    },
    [integer, max, min],
  );

  const commitText = useCallback(
    (raw: string): void => {
      const trimmed = raw.trim();
      const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
      const next = Number.isFinite(parsed)
        ? clampAndNormalize(parsed)
        : clampAndNormalize(fallback ?? value);
      setText(String(next));
      onValueChange(next);
    },
    [clampAndNormalize, fallback, onValueChange, value],
  );

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onWheelInput = (): void => commitText(el.value);
    el.addEventListener('number-wheel-input', onWheelInput);
    return () => el.removeEventListener('number-wheel-input', onWheelInput);
  }, [commitText]);

  return (
    <input
      {...rest}
      ref={inputRef}
      type="number"
      min={Number.isFinite(min) ? min : undefined}
      max={Number.isFinite(max) ? max : undefined}
      value={text}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const trimmed = raw.trim();
        if (trimmed === '' || trimmed.endsWith('.') || trimmed === '-') return;
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) return;
        const normalized = integer ? Math.round(parsed) : parsed;
        if (normalized >= min && normalized <= max) {
          onValueChange(normalized);
        }
      }}
      onBlur={(e) => {
        commitText(e.target.value);
        onBlur?.(e);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitText(e.currentTarget.value);
        }
        onKeyDown?.(e);
      }}
    />
  );
};
