import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface CustomSelectOption {
  value: string;
  label: string;
  hint?: string;
  meta?: string;
  disabled?: boolean;
}

export interface CustomSelectGroup {
  label: string;
  options: CustomSelectOption[];
}

export interface CustomSelectProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options?: CustomSelectOption[];
  groups?: CustomSelectGroup[];
  disabled?: boolean;
  ariaLabel?: string;
  title?: string;
  className?: string;
  placeholder?: string;
  testId?: string;
}

interface MenuCoords {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: "bottom" | "top";
}

export function CustomSelect({
  id,
  value,
  onChange,
  options,
  groups,
  disabled = false,
  ariaLabel,
  title,
  className = "",
  placeholder = "Select…",
  testId,
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const typeaheadRef = useRef<{ buffer: string; timer: number | null }>({ buffer: "", timer: null });
  const listboxId = useId();

  const normalizedGroups: CustomSelectGroup[] = useMemo(() => {
    if (groups && groups.length > 0) {
      return groups.filter((g) => g.options.length > 0);
    }
    if (options && options.length > 0) {
      return [{ label: "", options }];
    }
    return [];
  }, [groups, options]);

  const flatOptions: CustomSelectOption[] = useMemo(
    () => normalizedGroups.flatMap((g) => g.options),
    [normalizedGroups],
  );

  const selectedOption = useMemo(
    () => flatOptions.find((opt) => opt.value === value) ?? null,
    [flatOptions, value],
  );

  const findNextEnabledIndex = useCallback(
    (startIndex: number, delta: 1 | -1): number => {
      if (flatOptions.length === 0) return -1;
      let idx = startIndex;
      for (let step = 0; step < flatOptions.length; step++) {
        idx = (idx + delta + flatOptions.length) % flatOptions.length;
        if (!flatOptions[idx].disabled) return idx;
      }
      return -1;
    },
    [flatOptions],
  );

  const findEdgeEnabledIndex = useCallback(
    (fromEnd: boolean): number => {
      if (flatOptions.length === 0) return -1;
      if (!fromEnd) {
        return flatOptions.findIndex((opt) => !opt.disabled);
      }
      for (let i = flatOptions.length - 1; i >= 0; i--) {
        if (!flatOptions[i].disabled) return i;
      }
      return -1;
    },
    [flatOptions],
  );

  const computeCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const gap = 5;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const desiredMaxHeight = 280;
    const spaceBelow = viewportH - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openUpward = spaceBelow < 160 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      110,
      Math.min(desiredMaxHeight, openUpward ? spaceAbove : spaceBelow),
    );
    const width = Math.min(Math.max(rect.width, 180), viewportW - margin * 2);
    const left = Math.max(margin, Math.min(rect.left, viewportW - width - margin));
    const top = openUpward
      ? Math.max(margin, rect.top - gap)
      : Math.min(viewportH - margin, rect.bottom + gap);
    setCoords({
      top,
      left,
      width,
      maxHeight,
      placement: openUpward ? "top" : "bottom",
    });
  }, []);

  const closeMenu = useCallback((returnFocus: boolean) => {
    setOpen(false);
    if (returnFocus) {
      window.requestAnimationFrame(() => {
        triggerRef.current?.focus();
      });
    }
  }, []);

  const openMenu = useCallback(() => {
    if (disabled || flatOptions.length === 0) return;
    const selectedIdx = flatOptions.findIndex((opt) => opt.value === value && !opt.disabled);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : findEdgeEnabledIndex(false));
    computeCoords();
    setOpen(true);
  }, [computeCoords, disabled, findEdgeEnabledIndex, flatOptions, value]);

  const selectOption = useCallback(
    (opt: CustomSelectOption) => {
      if (opt.disabled) return;
      if (opt.value !== value) {
        onChange(opt.value);
      }
      closeMenu(true);
    },
    [closeMenu, onChange, value],
  );

  useLayoutEffect(() => {
    if (!open) return;
    computeCoords();
  }, [open, computeCoords, flatOptions.length]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target
        && (triggerRef.current?.contains(target) || menuRef.current?.contains(target))
      ) {
        return;
      }
      closeMenu(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };
    const handleReposition = () => computeCoords();
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [open, closeMenu, computeCoords]);

  useEffect(() => {
    if (!open || activeIndex < 0 || !menuRef.current) return;
    const activeEl = menuRef.current.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  useEffect(() => {
    return () => {
      if (typeaheadRef.current.timer !== null) {
        window.clearTimeout(typeaheadRef.current.timer);
      }
    };
  }, []);

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else {
        setActiveIndex((prev) => findNextEnabledIndex(prev < 0 ? -1 : prev, 1));
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else {
        setActiveIndex((prev) => findNextEnabledIndex(prev < 0 ? 0 : prev, -1));
      }
      return;
    }
    if (event.key === "Home" && open) {
      event.preventDefault();
      setActiveIndex(findEdgeEnabledIndex(false));
      return;
    }
    if (event.key === "End" && open) {
      event.preventDefault();
      setActiveIndex(findEdgeEnabledIndex(true));
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) {
        openMenu();
      } else if (activeIndex >= 0 && flatOptions[activeIndex] && !flatOptions[activeIndex].disabled) {
        selectOption(flatOptions[activeIndex]);
      } else {
        closeMenu(true);
      }
      return;
    }
    if (event.key === "Tab" && open) {
      closeMenu(false);
      return;
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const nextBuffer = (typeaheadRef.current.buffer + event.key).toLowerCase();
      typeaheadRef.current.buffer = nextBuffer;
      if (typeaheadRef.current.timer !== null) {
        window.clearTimeout(typeaheadRef.current.timer);
      }
      typeaheadRef.current.timer = window.setTimeout(() => {
        typeaheadRef.current.buffer = "";
        typeaheadRef.current.timer = null;
      }, 500);
      const matchIdx = flatOptions.findIndex(
        (opt) => !opt.disabled && opt.label.toLowerCase().startsWith(nextBuffer),
      );
      if (matchIdx >= 0) {
        if (open) {
          setActiveIndex(matchIdx);
        } else {
          onChange(flatOptions[matchIdx].value);
        }
      }
    }
  };

  let runningIndex = -1;

  return (
    <div className={`fn-select-root ${open ? "is-open" : ""} ${disabled ? "is-disabled" : ""} ${className}`.trim()}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className="fn-select-trigger"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-label={ariaLabel}
        title={title ?? selectedOption?.label}
        disabled={disabled}
        data-testid={testId}
        onClick={() => {
          if (open) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="fn-select-value">
          <span className="fn-select-value-label">
            {selectedOption ? selectedOption.label : placeholder}
          </span>
          {selectedOption?.meta && (
            <span className="fn-select-value-meta tabular-nums">{selectedOption.meta}</span>
          )}
        </span>
        <svg
          className="fn-select-chevron"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>

      {open && coords && createPortal(
        <div
          ref={menuRef}
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          className={`fn-select-menu is-${coords.placement}`}
          style={{
            top: coords.placement === "top" ? undefined : `${coords.top}px`,
            bottom: coords.placement === "top" ? `${window.innerHeight - coords.top}px` : undefined,
            left: `${coords.left}px`,
            width: `${coords.width}px`,
            maxHeight: `${coords.maxHeight}px`,
          }}
        >
          {normalizedGroups.map((group, groupIndex) => (
            <div key={group.label || `g-${groupIndex}`} className="fn-select-group" role="group" aria-label={group.label || undefined}>
              {group.label && (
                <div className="fn-select-group-label" role="presentation">
                  {group.label}
                </div>
              )}
              {group.options.map((opt) => {
                runningIndex += 1;
                const optionIdx = runningIndex;
                const isSelected = opt.value === value;
                const isActive = optionIdx === activeIndex;
                return (
                  <div
                    key={opt.value}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={opt.disabled ? "true" : undefined}
                    data-option-index={optionIdx}
                    className={`fn-select-option${isSelected ? " is-selected" : ""}${isActive ? " is-active" : ""}${opt.disabled ? " is-disabled" : ""}`}
                    onMouseEnter={() => {
                      if (!opt.disabled) setActiveIndex(optionIdx);
                    }}
                    onMouseDown={(event) => {
                      // Prevent blur/focus loss before click completes
                      event.preventDefault();
                    }}
                    onClick={() => selectOption(opt)}
                  >
                    <span className="fn-select-option-main">
                      <span className="fn-select-option-label">{opt.label}</span>
                      {opt.hint && <span className="fn-select-option-hint">{opt.hint}</span>}
                    </span>
                    <span className="fn-select-option-right">
                      {opt.meta && <span className="fn-select-option-meta tabular-nums">{opt.meta}</span>}
                      {isSelected && (
                        <svg
                          className="fn-select-check"
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.3"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M20 6 9 17l-5-5" />
                        </svg>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
