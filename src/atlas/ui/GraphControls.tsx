import * as Popover from "@radix-ui/react-popover";
import * as Slider from "@radix-ui/react-slider";
import * as Tooltip from "@radix-ui/react-tooltip";
import { Maximize2, Monitor, Moon, RotateCcw, SlidersHorizontal, Sun } from "lucide-react";
import type React from "react";
import { DEFAULT_GRAPH_PHYSICS, type GraphPhysicsConfig } from "./graph/types.js";
import type { ThemePreference } from "./theme.js";

interface GraphControlsProps {
  physics: GraphPhysicsConfig;
  onPhysicsChange: (next: GraphPhysicsConfig) => void;
  onZoomToFit: () => void;
  themePreference: ThemePreference;
  onCycleTheme: () => void;
}

function ControlIconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <button
          type="button"
          onClick={onClick}
          aria-label={label}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          {children}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side="bottom"
          sideOffset={6}
          className="z-50 rounded-md border border-line bg-bar/95 px-2.5 py-1 text-[11px] font-medium text-ink-bold shadow-md backdrop-blur-md"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function PhysicsSlider({
  label,
  valueDisplay,
  value,
  min,
  max,
  step,
  onChange,
}: {
  label: string;
  valueDisplay: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (val: number) => void;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between text-[11.5px]">
        <span className="text-ink-dim">{label}</span>
        <span className="font-mono text-[11px] text-ink-bold">{valueDisplay}</span>
      </div>
      <Slider.Root
        className="relative flex h-4 w-full touch-none select-none items-center"
        value={[value]}
        min={min}
        max={max}
        step={step}
        onValueChange={([v]) => {
          if (v !== undefined) onChange(v);
        }}
      >
        <Slider.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-line">
          <Slider.Range className="absolute h-full bg-accent" />
        </Slider.Track>
        <Slider.Thumb className="block h-3.5 w-3.5 rounded-full border border-line-focus bg-surface shadow-sm transition-transform hover:scale-110 focus:outline-none focus:ring-2 focus:ring-accent" />
      </Slider.Root>
    </div>
  );
}

export function GraphControls({
  physics,
  onPhysicsChange,
  onZoomToFit,
  themePreference,
  onCycleTheme,
}: GraphControlsProps) {
  const themeLabel =
    themePreference === "system"
      ? "主题：跟随系统"
      : themePreference === "light"
        ? "主题：浅色纸感"
        : "主题：深色石墨";

  return (
    <div className="flex items-center gap-1 rounded-xl border border-line bg-bar/85 p-1 shadow-sm backdrop-blur-md">
      <Popover.Root>
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <Popover.Trigger asChild>
              <button
                type="button"
                aria-label="图谱物理与显示参数"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <SlidersHorizontal className="h-4 w-4" />
              </button>
            </Popover.Trigger>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content
              side="bottom"
              sideOffset={6}
              className="z-50 rounded-md border border-line bg-bar/95 px-2.5 py-1 text-[11px] font-medium text-ink-bold shadow-md backdrop-blur-md"
            >
              图谱参数与物理力场
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>

        <Popover.Portal>
          <Popover.Content
            side="bottom"
            align="end"
            sideOffset={8}
            className="z-50 w-64 rounded-xl border border-line bg-bar/95 p-3.5 shadow-lg backdrop-blur-xl"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-xs font-semibold text-ink-bold">图谱物理与显示</span>
              <button
                type="button"
                onClick={() => onPhysicsChange(DEFAULT_GRAPH_PHYSICS)}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold"
              >
                <RotateCcw className="h-3 w-3" />
                重置
              </button>
            </div>
            <div className="flex flex-col gap-3">
              <PhysicsSlider
                label="排斥力"
                valueDisplay={String(Math.abs(physics.chargeStrength))}
                value={Math.abs(physics.chargeStrength)}
                min={30}
                max={260}
                step={5}
                onChange={(v) => onPhysicsChange({ ...physics, chargeStrength: -v })}
              />
              <PhysicsSlider
                label="连线长度"
                valueDisplay={`${physics.linkDistance}px`}
                value={physics.linkDistance}
                min={28}
                max={140}
                step={4}
                onChange={(v) => onPhysicsChange({ ...physics, linkDistance: v })}
              />
              <PhysicsSlider
                label="向心引力"
                valueDisplay={physics.centerStrength.toFixed(3)}
                value={physics.centerStrength}
                min={0.01}
                max={0.16}
                step={0.005}
                onChange={(v) => onPhysicsChange({ ...physics, centerStrength: v })}
              />
              <PhysicsSlider
                label="标签渐显阈值"
                valueDisplay={`${physics.labelFadeZoom.toFixed(2)}×`}
                value={physics.labelFadeZoom}
                min={0.35}
                max={1.6}
                step={0.05}
                onChange={(v) => onPhysicsChange({ ...physics, labelFadeZoom: v })}
              />
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      <ControlIconButton label="适应画布 (F)" onClick={onZoomToFit}>
        <Maximize2 className="h-4 w-4" />
      </ControlIconButton>

      <ControlIconButton label={themeLabel} onClick={onCycleTheme}>
        {themePreference === "light" ? (
          <Sun className="h-4 w-4" />
        ) : themePreference === "dark" ? (
          <Moon className="h-4 w-4" />
        ) : (
          <Monitor className="h-4 w-4" />
        )}
      </ControlIconButton>
    </div>
  );
}
