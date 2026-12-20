import { useState } from "react";
import { Button } from "@888ga/ui/button";
import { Checkbox } from "@888ga/ui/checkbox";
import { Input } from "@888ga/ui/input";
import { Label } from "@888ga/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@888ga/ui/select";
import { RiAddLine, RiSubtractLine } from "@remixicon/react";

import { parseFilterDsl } from "@/lib/filter-contract/filter-dsl";
import {
  analyticsFilterRegistry,
  type FilterCondition,
  type FilterContextIntrinsicTarget,
  type FilterDurationTarget,
  type FilterDurationUnit,
  type FilterEntityRoot,
  type FilterExpression,
  type FilterOperator,
  type FilterTargetExpression,
  type FilterTimeAnchorTarget,
  type FilterValue,
  type FilterValueKind,
} from "@/lib/filter-contract/index";
import type { AppMessages } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

import {
  dateTimeInputValueToLiteral,
  dateTimeLiteralAtLocalDayStart,
  dateTimeLiteralToInputValue,
} from "./datetime-input";
import type { EditorCondition } from "./model";
import { filterValueText } from "./model";

export function advancedConditionForEditor(
  condition: EditorCondition,
): FilterCondition | undefined {
  if (condition.advancedExpression?.kind === "condition")
    return condition.advancedExpression;
  if (!condition.advancedText) return undefined;
  try {
    const parsed = parseFilterDsl(
      condition.advancedText,
      analyticsFilterRegistry,
    );
    return parsed.root?.kind === "condition" ? parsed.root : undefined;
  } catch {
    return undefined;
  }
}

export function entityRootForTarget(
  target: FilterTargetExpression | undefined,
): FilterEntityRoot | undefined {
  if (!target) return undefined;
  if (target.kind === "entity-root") return target.entity;
  if (target.kind === "selector" && target.collection.kind === "entity-root")
    return target.collection.entity;
  return undefined;
}

export function isFilterTargetExpression(
  value: FilterCondition["value"],
): value is FilterDurationTarget | FilterTimeAnchorTarget {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "kind" in value,
  );
}

export function occurrenceEntity(
  target: FilterTargetExpression,
): "event" | "page" | undefined {
  if (target.kind === "entity-root")
    return target.entity === "event" || target.entity === "page"
      ? target.entity
      : undefined;
  if (target.kind === "selector") return occurrenceEntity(target.collection);
  if (target.kind === "reducer") return occurrenceEntity(target.input);
  return undefined;
}

export function withOccurrenceEntity(
  target: FilterTargetExpression,
  entity: "event" | "page",
): FilterTargetExpression {
  if (target.kind === "entity-root") return { ...target, entity };
  if (target.kind === "selector")
    return {
      ...target,
      collection: withOccurrenceEntity(target.collection, entity),
    };
  if (target.kind === "reducer")
    return { ...target, input: withOccurrenceEntity(target.input, entity) };
  return { kind: "entity-root", entity };
}

export function sequenceStepEntity(
  target: FilterTargetExpression,
): "event" | "page" | undefined {
  return occurrenceEntity(target);
}

export function currentMemberPath(
  target: FilterTargetExpression,
): string | undefined {
  const parts: string[] = [];
  let current = target;
  while (current.kind === "member") {
    parts.unshift(current.member);
    current = current.object;
  }
  return current.kind === "context-root" && current.context === "current"
    ? parts.join(".")
    : undefined;
}

export function memberPathForField(field: string): string {
  return /^(event|page|session|visitor)\./u.test(field)
    ? field.slice(field.indexOf(".") + 1)
    : field;
}

export function currentMemberTarget(path: string): FilterTargetExpression {
  return path
    .split(".")
    .reduce<FilterTargetExpression>(
      (object, member) => ({ kind: "member", object, member }),
      { kind: "context-root", context: "current" },
    );
}

export function conditionForIntrinsic(
  expression: FilterExpression,
  intrinsic: FilterContextIntrinsicTarget,
): FilterCondition | undefined {
  const matches = (condition: FilterCondition) =>
    condition.target === intrinsic ||
    (intrinsic.context === "period" &&
      intrinsic.intrinsic === "items" &&
      condition.target.kind === "reducer" &&
      condition.target.reducer === "count" &&
      condition.target.input === intrinsic);
  const fromTarget = (
    target: FilterTargetExpression,
  ): FilterCondition | undefined => {
    if (target.kind === "selector")
      return fromExpression(target.predicate) ?? fromTarget(target.collection);
    if (target.kind === "member") return fromTarget(target.object);
    if (target.kind === "context-intrinsic" && target.intrinsic === "same")
      return fromTarget(target.input);
    if (target.kind === "occurrence-time") return fromTarget(target.input);
    if (target.kind === "projection") return fromTarget(target.collection);
    if (target.kind === "reducer") return fromTarget(target.input);
    if (target.kind === "arithmetic")
      return fromTarget(target.left) ?? fromTarget(target.right);
    if (target.kind === "bucket") return fromTarget(target.input);
    if (target.kind === "window")
      return fromTarget(target.collection) ?? fromTarget(target.anchor);
    if (target.kind === "periods") return fromTarget(target.collection);
    if (target.kind === "sequence") {
      for (const step of target.steps) {
        const found = fromTarget(step);
        if (found) return found;
      }
    }
    if (target.kind === "adjacent") return fromTarget(target.sequence);
    if (target.kind === "without")
      return fromTarget(target.sequence) ?? fromTarget(target.excluded);
    return undefined;
  };
  const fromExpression = (
    node: FilterExpression,
  ): FilterCondition | undefined => {
    if (node.kind === "condition") {
      if (matches(node)) return node;
      return fromTarget(node.target);
    }
    if (node.kind === "not") return fromExpression(node.child);
    for (const child of node.children) {
      const found = fromExpression(child);
      if (found) return found;
    }
    return undefined;
  };
  return fromExpression(expression);
}

export const ELAPSED_DURATION_UNITS: readonly FilterDurationUnit[] = [
  "ms",
  "s",
  "m",
  "h",
  "d",
  "w",
];

export const TIME_ANCHOR_UNITS = ELAPSED_DURATION_UNITS;
export const TIME_FILTER_VALUE_OFFSET_UNITS: readonly FilterDurationUnit[] = [
  "ms",
  "s",
  "m",
  "h",
  "d",
  "w",
  "mo",
  "y",
];
export const TIME_FILTER_VALUE_UNIT_LABELS: Record<
  FilterDurationUnit,
  keyof AppMessages["filterBuilder"]["advancedEditor"]["timeUnits"]
> = {
  ms: "milliseconds",
  s: "seconds",
  m: "minutes",
  h: "hours",
  d: "days",
  w: "weeks",
  mo: "months",
  y: "years",
};

export function isDurationValue(value: unknown): value is FilterDurationTarget {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { kind?: unknown }).kind === "duration",
  );
}

export function isTimeAnchorValue(
  value: unknown,
): value is FilterTimeAnchorTarget {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { kind?: unknown }).kind === "time-anchor",
  );
}

export function durationAt(
  value: FilterCondition["value"],
  index: number,
): FilterDurationTarget {
  const item = Array.isArray(value) ? value[index] : value;
  return isDurationValue(item)
    ? item
    : { kind: "duration", amount: 1, unit: "d" };
}

export function timeAnchorAt(
  value: FilterCondition["value"],
  index: number,
): FilterTimeAnchorTarget {
  const item = Array.isArray(value) ? value[index] : value;
  return isTimeAnchorValue(item)
    ? item
    : {
        kind: "time-anchor",
        anchor: "now",
        offset: { kind: "duration", amount: -14, unit: "d" },
      };
}

export function timeFilterValueAt(
  value: FilterCondition["value"],
  index: number,
  timeZone: string | undefined,
  between: boolean,
): string | FilterTimeAnchorTarget {
  const item = Array.isArray(value) ? value[index] : value;
  if (typeof item === "string" || isTimeAnchorValue(item)) return item;
  return dateTimeLiteralAtLocalDayStart(
    timeZone,
    between && index === 0 ? -1 : 0,
  );
}

export function TimeOffsetAmountInput({
  amount,
  messages,
  onChange,
}: {
  amount: number;
  messages: AppMessages;
  onChange: (amount: number) => void;
}) {
  const [negative, setNegative] = useState(amount < 0);
  const magnitude = Math.abs(amount);

  return (
    <div className="flex min-w-0">
      <Button
        type="button"
        variant="outline"
        size="icon"
        className="h-8 w-8 shrink-0 rounded-r-none border-r-0 font-mono text-sm"
        aria-label={messages.filterBuilder.advancedEditor.toggleOffsetSign}
        aria-pressed={negative}
        onClick={() => {
          const nextNegative = !negative;
          setNegative(nextNegative);
          onChange(nextNegative ? -magnitude : magnitude);
        }}
      >
        {negative ? (
          <RiSubtractLine aria-hidden="true" className="size-4" />
        ) : (
          <RiAddLine aria-hidden="true" className="size-4" />
        )}
      </Button>
      <Input
        type="number"
        min={0}
        step="any"
        className="rounded-l-none"
        value={magnitude}
        onChange={(event) => {
          const nextMagnitude = Number(event.target.value);
          if (Number.isFinite(nextMagnitude))
            onChange(negative ? -nextMagnitude : nextMagnitude);
        }}
      />
    </div>
  );
}

export function CurrentTimeValueEditor({
  operator,
  value,
  timeZone,
  messages,
  onChange,
}: {
  operator: FilterOperator;
  value: FilterCondition["value"];
  timeZone: string | undefined;
  messages: AppMessages;
  onChange: (value: FilterCondition["value"]) => void;
}) {
  const between = operator === "between";
  const indices = between ? ([0, 1] as const) : ([0] as const);
  const readValue = (index: number) =>
    timeFilterValueAt(value, index, timeZone, between);
  const updateValue = (
    index: number,
    nextValue: string | FilterTimeAnchorTarget,
  ) => {
    if (!between) {
      onChange(nextValue);
      return;
    }
    const nextValues: [
      string | FilterTimeAnchorTarget,
      string | FilterTimeAnchorTarget,
    ] = [readValue(0), readValue(1)];
    nextValues[index] = nextValue;
    onChange(nextValues);
  };

  return (
    <div
      className={cn(
        "sm:col-span-2",
        between ? "grid gap-3 sm:grid-cols-2" : "space-y-3",
      )}
    >
      {indices.map((index) => {
        const currentValue = readValue(index);
        const currentAnchor = isTimeAnchorValue(currentValue)
          ? currentValue
          : undefined;
        const relative = currentAnchor !== undefined;
        const endpointLabel = between
          ? index === 0
            ? messages.filterBuilder.rangeStartPlaceholder
            : messages.filterBuilder.rangeEndPlaceholder
          : messages.filterBuilder.valueType;

        return (
          <div key={index} className="min-w-0 space-y-2">
            <Select
              value={relative ? "relative" : "fixed"}
              onValueChange={(mode) => {
                if (mode === "relative") {
                  updateValue(index, { kind: "time-anchor", anchor: "now" });
                } else if (mode === "fixed") {
                  updateValue(
                    index,
                    dateTimeLiteralAtLocalDayStart(
                      timeZone,
                      between && index === 0 ? -1 : 0,
                    ),
                  );
                }
              }}
            >
              <SelectTrigger className="w-full" aria-label={endpointLabel}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="fixed">
                  {messages.filterBuilder.advancedEditor.fixedTime}
                </SelectItem>
                <SelectItem value="relative">
                  {
                    messages.filterBuilder.advancedEditor.targetKinds[
                      "time-anchor"
                    ]
                  }
                </SelectItem>
              </SelectContent>
            </Select>

            {currentAnchor ? (
              <div className="space-y-2">
                <Select
                  value={currentAnchor.anchor}
                  onValueChange={(anchor) => {
                    if (
                      anchor === "now" ||
                      anchor === "range.start" ||
                      anchor === "range.end"
                    )
                      updateValue(index, { ...currentAnchor, anchor });
                  }}
                >
                  <SelectTrigger
                    className="w-full"
                    aria-label={
                      messages.filterBuilder.advancedEditor.targetKinds[
                        "time-anchor"
                      ]
                    }
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="now">@now</SelectItem>
                    <SelectItem value="range.start">@range.start</SelectItem>
                    <SelectItem value="range.end">@range.end</SelectItem>
                  </SelectContent>
                </Select>

                <label className="flex min-h-9 items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox
                    checked={currentAnchor.offset !== undefined}
                    onCheckedChange={(checked) => {
                      if (checked === true)
                        updateValue(index, {
                          ...currentAnchor,
                          offset: currentAnchor.offset ?? {
                            kind: "duration",
                            amount: currentAnchor.anchor === "now" ? -1 : 0,
                            unit: "d",
                          },
                        });
                      else if (currentAnchor.offset) {
                        const { offset: _offset, ...withoutOffset } =
                          currentAnchor;
                        updateValue(index, withoutOffset);
                      }
                    }}
                  />
                  {messages.filterBuilder.advancedEditor.applyOffset}
                </label>

                {currentAnchor.offset ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label>
                        {messages.filterBuilder.advancedEditor.durationAmount}
                      </Label>
                      <TimeOffsetAmountInput
                        amount={currentAnchor.offset.amount}
                        messages={messages}
                        onChange={(amount) =>
                          updateValue(index, {
                            ...currentAnchor,
                            offset: { ...currentAnchor.offset!, amount },
                          })
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label>{messages.filterBuilder.durationUnit}</Label>
                      <Select
                        value={currentAnchor.offset.unit}
                        onValueChange={(unit) => {
                          if (
                            (
                              TIME_FILTER_VALUE_OFFSET_UNITS as readonly string[]
                            ).includes(unit)
                          )
                            updateValue(index, {
                              ...currentAnchor,
                              offset: {
                                ...currentAnchor.offset!,
                                unit: unit as FilterDurationUnit,
                              },
                            });
                        }}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {TIME_FILTER_VALUE_OFFSET_UNITS.map((unit) => (
                            <SelectItem key={unit} value={unit}>
                              {
                                messages.filterBuilder.advancedEditor.timeUnits[
                                  TIME_FILTER_VALUE_UNIT_LABELS[unit]
                                ]
                              }
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <Input
                type="datetime-local"
                value={dateTimeLiteralToInputValue(currentValue, timeZone)}
                aria-label={endpointLabel}
                onChange={(event) =>
                  updateValue(
                    index,
                    dateTimeInputValueToLiteral(event.target.value, timeZone),
                  )
                }
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function editorTextFromFilterValue(
  value: FilterValue | readonly FilterValue[],
): string {
  return Array.isArray(value)
    ? value.map(filterValueText).join(", ")
    : value === null
      ? "null"
      : String(value);
}

export function parseAdvancedLiteral(
  raw: string,
  valueKind: FilterValueKind,
  scalarKind: EditorCondition["scalarKind"],
): FilterValue {
  if (valueKind === "number" || scalarKind === "number") return Number(raw);
  if (valueKind === "boolean" || scalarKind === "boolean")
    return raw === "true";
  if (valueKind === "json-scalar" && raw === "null") return null;
  return raw;
}
