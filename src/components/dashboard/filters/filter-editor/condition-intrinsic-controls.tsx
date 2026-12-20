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

import type { RegisteredFilterField } from "@/lib/filter-contract/filter-registry";
import {
  type FilterCondition,
  type FilterContextIntrinsicTarget,
  type FilterDurationTarget,
  type FilterDurationUnit,
  type FilterOccurrenceTimeTarget,
  type FilterOperator,
  type FilterReducerTarget,
  type FilterTargetExpression,
  type FilterTimeAnchorTarget,
} from "@/lib/filter-contract/index";
import type { AppMessages } from "@/lib/i18n/messages";

import type { ContextIntrinsicLocation } from "./advanced-editor-model";
import {
  currentMemberPath,
  currentMemberTarget,
  durationAt,
  ELAPSED_DURATION_UNITS,
  memberPathForField,
  occurrenceEntity,
  TIME_ANCHOR_UNITS,
  timeAnchorAt,
} from "./time-value-editor";

export interface ConditionIntrinsicControlsProps {
  messages: AppMessages;
  occurrenceTimeTarget: FilterOccurrenceTimeTarget | undefined;
  occurrenceReducer: FilterReducerTarget | undefined;
  intrinsicTarget: FilterContextIntrinsicTarget | undefined;
  intrinsicLocation: ContextIntrinsicLocation | undefined;
  intrinsicCondition: FilterCondition | undefined;
  advancedCondition: FilterCondition | undefined;
  sameFieldOptions: readonly RegisteredFilterField[];
  samePayloadAllowed: boolean;
  operator: string;
  needsValue: boolean;
  setOccurrenceReducer: (reducer: "first" | "last" | "nth") => void;
  setOccurrenceEntity: (entity: "event" | "page") => void;
  setOccurrenceIndex: (raw: string) => void;
  setOccurrenceAnchor: (
    index: number,
    update: (anchor: FilterTimeAnchorTarget) => FilterTimeAnchorTarget,
  ) => void;
  replaceAdvancedTarget: (
    target: FilterTargetExpression,
    replacement: FilterTargetExpression,
  ) => void;
  updateIntrinsicCondition: (
    update: (current: FilterCondition) => FilterCondition,
  ) => void;
  setIntrinsicDuration: (
    index: number,
    update: Partial<FilterDurationTarget>,
  ) => void;
}

export function ConditionIntrinsicControls({
  messages,
  occurrenceTimeTarget,
  occurrenceReducer,
  intrinsicTarget,
  intrinsicLocation,
  intrinsicCondition,
  advancedCondition,
  sameFieldOptions,
  samePayloadAllowed,
  operator,
  needsValue,
  setOccurrenceReducer,
  setOccurrenceEntity,
  setOccurrenceIndex,
  setOccurrenceAnchor,
  replaceAdvancedTarget,
  updateIntrinsicCondition,
  setIntrinsicDuration,
}: ConditionIntrinsicControlsProps) {
  return (
    <>
      {occurrenceTimeTarget && occurrenceReducer ? (
        <div className="grid gap-2 sm:col-span-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>
              {messages.filterBuilder.advancedEditor.occurrenceKind}
            </Label>
            <Select
              value={occurrenceReducer.reducer}
              onValueChange={(value) => {
                if (value === "first" || value === "last" || value === "nth")
                  setOccurrenceReducer(value);
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="first">first(...)</SelectItem>
                <SelectItem value="last">last(...)</SelectItem>
                <SelectItem value="nth">nth(...)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>
              {messages.filterBuilder.advancedEditor.occurrenceEntity}
            </Label>
            <Select
              value={occurrenceEntity(occurrenceReducer.input) ?? "event"}
              onValueChange={(value) => {
                if (value === "event" || value === "page")
                  setOccurrenceEntity(value);
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="event">
                  {messages.filterBuilder.fieldLabels.event}
                </SelectItem>
                <SelectItem value="page">
                  {messages.filterBuilder.fieldLabels.page}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          {occurrenceReducer.reducer === "nth" ? (
            <div className="space-y-1">
              <Label>
                {messages.filterBuilder.advancedEditor.occurrenceIndex}
              </Label>
              <Input
                type="number"
                min={1}
                step={1}
                value={occurrenceReducer.index ?? 1}
                onChange={(event) => setOccurrenceIndex(event.target.value)}
              />
            </div>
          ) : null}
          {needsValue
            ? (operator === "between" ? [0, 1] : [0]).map((index) => {
                const anchor = timeAnchorAt(advancedCondition?.value, index);
                const hasOffset = anchor.offset !== undefined;
                const offset = anchor.offset ?? {
                  kind: "duration" as const,
                  amount: anchor.anchor === "now" ? -14 : 0,
                  unit: "d" as const,
                };
                return (
                  <div
                    key={index}
                    className="grid gap-2 sm:col-span-2 sm:grid-cols-2"
                  >
                    <div className="space-y-1">
                      <Label>
                        {operator === "between"
                          ? `${messages.filterBuilder.advancedEditor.literalValue} ${index + 1}`
                          : messages.filterBuilder.advancedEditor.literalValue}
                      </Label>
                      <Select
                        value={anchor.anchor}
                        onValueChange={(value) => {
                          if (
                            value === "now" ||
                            value === "range.start" ||
                            value === "range.end"
                          )
                            setOccurrenceAnchor(index, (current) => ({
                              ...current,
                              anchor: value,
                            }));
                        }}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="now">@now</SelectItem>
                          <SelectItem value="range.start">
                            @range.start
                          </SelectItem>
                          <SelectItem value="range.end">@range.end</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <label className="flex min-h-9 items-center gap-2 text-xs text-muted-foreground">
                      <Checkbox
                        checked={hasOffset}
                        onCheckedChange={(checked) => {
                          setOccurrenceAnchor(index, (current) => {
                            if (checked === true)
                              return {
                                ...current,
                                offset: current.offset ?? {
                                  kind: "duration",
                                  amount: current.anchor === "now" ? -14 : 0,
                                  unit: "d",
                                },
                              };
                            const { offset: _offset, ...withoutOffset } =
                              current;
                            return withoutOffset;
                          });
                        }}
                      />
                      {messages.filterBuilder.advancedEditor.applyOffset}
                    </label>
                    {hasOffset ? (
                      <>
                        <div className="space-y-1">
                          <Label>
                            {
                              messages.filterBuilder.advancedEditor
                                .durationAmount
                            }
                          </Label>
                          <Input
                            type="number"
                            step="any"
                            value={offset.amount}
                            onChange={(event) => {
                              const amount = Number(event.target.value);
                              if (Number.isFinite(amount))
                                setOccurrenceAnchor(index, (current) => ({
                                  ...current,
                                  offset: { ...offset, amount },
                                }));
                            }}
                          />
                        </div>
                        <div className="space-y-1">
                          <Label>{messages.filterBuilder.durationUnit}</Label>
                          <Select
                            value={offset.unit}
                            onValueChange={(value) => {
                              if (
                                (
                                  TIME_ANCHOR_UNITS as readonly string[]
                                ).includes(value)
                              )
                                setOccurrenceAnchor(index, (current) => ({
                                  ...current,
                                  offset: {
                                    ...offset,
                                    unit: value as FilterDurationUnit,
                                  },
                                }));
                            }}
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {TIME_ANCHOR_UNITS.map((unit) => (
                                <SelectItem key={unit} value={unit}>
                                  {unit}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </>
                    ) : null}
                  </div>
                );
              })
            : null}
        </div>
      ) : null}

      {intrinsicTarget?.context === "sequence" &&
      intrinsicTarget.intrinsic === "gap" ? (
        <div className="grid gap-2 sm:col-span-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>{messages.filterBuilder.advancedEditor.fromStep}</Label>
            <Select
              value={String(intrinsicTarget.from)}
              onValueChange={(value) => {
                const from = Number(value);
                const length = intrinsicLocation?.sequence?.steps.length ?? 0;
                if (!Number.isSafeInteger(from) || from < 1 || from >= length)
                  return;
                const to = Math.max(intrinsicTarget.to, from + 1);
                replaceAdvancedTarget(intrinsicTarget, {
                  ...intrinsicTarget,
                  from,
                  to: Math.min(to, length),
                });
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(intrinsicLocation?.sequence?.steps ?? [])
                  .slice(0, -1)
                  .map((_, index) => (
                    <SelectItem key={index + 1} value={String(index + 1)}>
                      {index + 1}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>{messages.filterBuilder.advancedEditor.toStep}</Label>
            <Select
              value={String(intrinsicTarget.to)}
              onValueChange={(value) => {
                const to = Number(value);
                if (!Number.isSafeInteger(to) || to <= intrinsicTarget.from)
                  return;
                replaceAdvancedTarget(intrinsicTarget, {
                  ...intrinsicTarget,
                  to,
                });
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(intrinsicLocation?.sequence?.steps ?? [])
                  .slice(intrinsicTarget.from)
                  .map((_, index) => {
                    const step = intrinsicTarget.from + index + 1;
                    return (
                      <SelectItem key={step} value={String(step)}>
                        {step}
                      </SelectItem>
                    );
                  })}
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}

      {intrinsicTarget?.context === "sequence" &&
      intrinsicTarget.intrinsic === "same" ? (
        <div className="grid gap-2 sm:col-span-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label>
              {messages.filterBuilder.advancedEditor.correlationTarget}
            </Label>
            <Select
              value={
                intrinsicTarget.input.kind === "event-payload" ||
                intrinsicTarget.input.kind === "current-payload"
                  ? "event.payload"
                  : currentMemberPath(intrinsicTarget.input)
                    ? (sameFieldOptions.find(
                        (field) =>
                          memberPathForField(field.id) ===
                          currentMemberPath(intrinsicTarget.input),
                      )?.id ?? "")
                    : ""
              }
              onValueChange={(value) => {
                if (value === "event.payload") {
                  if (!samePayloadAllowed) return;
                  replaceAdvancedTarget(intrinsicTarget, {
                    ...intrinsicTarget,
                    input: {
                      kind: "current-payload",
                      path:
                        intrinsicTarget.input.kind === "current-payload"
                          ? intrinsicTarget.input.path
                          : ("/productId" as never),
                    },
                  });
                  return;
                }
                if (sameFieldOptions.some((field) => field.id === value))
                  replaceAdvancedTarget(intrinsicTarget, {
                    ...intrinsicTarget,
                    input: currentMemberTarget(memberPathForField(value)),
                  });
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {sameFieldOptions.map((field) => (
                  <SelectItem key={field.id} value={field.id}>
                    {messages.filterBuilder.fieldLabels[field.id] ?? field.id}
                  </SelectItem>
                ))}
                {samePayloadAllowed ? (
                  <SelectItem value="event.payload">
                    {messages.filterBuilder.fieldLabels["event.payload"]}
                  </SelectItem>
                ) : null}
              </SelectContent>
            </Select>
          </div>
          {intrinsicTarget.input.kind === "event-payload" ||
          intrinsicTarget.input.kind === "current-payload" ? (
            <div className="space-y-1">
              <Label>{messages.filterBuilder.advancedEditor.jsonPointer}</Label>
              <Input
                value={intrinsicTarget.input.path}
                placeholder={
                  messages.filterBuilder.advancedEditor.jsonPointerPlaceholder
                }
                onChange={(event) => {
                  const input = intrinsicTarget.input;
                  if (
                    input.kind !== "event-payload" &&
                    input.kind !== "current-payload"
                  )
                    return;
                  replaceAdvancedTarget(intrinsicTarget, {
                    ...intrinsicTarget,
                    input: { ...input, path: event.target.value as never },
                  });
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {intrinsicTarget &&
      (intrinsicTarget.intrinsic === "span" ||
        intrinsicTarget.intrinsic === "gap") &&
      intrinsicCondition ? (
        <div className="grid gap-2 sm:col-span-2 sm:grid-cols-[minmax(8rem,0.7fr)_minmax(0,1fr)]">
          <div className="space-y-1">
            <Label>{messages.filterBuilder.match}</Label>
            <Select
              value={intrinsicCondition.operator}
              onValueChange={(value) => {
                if (!["gt", "gte", "lt", "lte", "between"].includes(value))
                  return;
                updateIntrinsicCondition((current) => ({
                  ...current,
                  operator: value as FilterOperator,
                  value:
                    value === "between"
                      ? [
                          durationAt(current.value, 0),
                          durationAt(current.value, 1),
                        ]
                      : durationAt(current.value, 0),
                }));
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["gt", "gte", "lt", "lte", "between"].map((value) => (
                  <SelectItem key={value} value={value}>
                    {messages.filterBuilder.operatorLabels[value] ?? value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {(intrinsicCondition.operator === "between" ? [0, 1] : [0]).map(
            (index) => {
              const duration = durationAt(intrinsicCondition.value, index);
              return (
                <div
                  key={index}
                  className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(5rem,0.45fr)]"
                >
                  <div className="space-y-1">
                    <Label>
                      {messages.filterBuilder.advancedEditor.durationAmount}
                    </Label>
                    <Input
                      type="number"
                      step="any"
                      value={duration.amount}
                      onChange={(event) => {
                        const amount = Number(event.target.value);
                        if (Number.isFinite(amount))
                          setIntrinsicDuration(index, { amount });
                      }}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label>{messages.filterBuilder.durationUnit}</Label>
                    <Select
                      value={duration.unit}
                      onValueChange={(value) => {
                        if (
                          (
                            ELAPSED_DURATION_UNITS as readonly string[]
                          ).includes(value)
                        )
                          setIntrinsicDuration(index, {
                            unit: value as FilterDurationUnit,
                          });
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {ELAPSED_DURATION_UNITS.map((unit) => (
                          <SelectItem key={unit} value={unit}>
                            {unit}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              );
            },
          )}
        </div>
      ) : null}

      {intrinsicTarget?.context === "period" &&
      intrinsicTarget.intrinsic === "items" &&
      intrinsicCondition ? (
        <div className="grid gap-2 sm:col-span-2 sm:grid-cols-[minmax(8rem,0.7fr)_minmax(0,1fr)]">
          <div className="space-y-1">
            <Label>
              {messages.filterBuilder.advancedEditor.periodItemCount}
            </Label>
            <Select
              value={intrinsicCondition.operator}
              onValueChange={(value) => {
                if (
                  !["eq", "gt", "gte", "lt", "lte", "between"].includes(value)
                )
                  return;
                updateIntrinsicCondition((current) => ({
                  ...current,
                  operator: value as FilterOperator,
                  value: value === "between" ? [1, 3] : 1,
                }));
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["eq", "gt", "gte", "lt", "lte", "between"].map((value) => (
                  <SelectItem key={value} value={value}>
                    {messages.filterBuilder.operatorLabels[value] ?? value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {(intrinsicCondition.operator === "between" ? [0, 1] : [0]).map(
            (index) => {
              const value = Array.isArray(intrinsicCondition.value)
                ? intrinsicCondition.value[index]
                : intrinsicCondition.value;
              return (
                <div key={index} className="space-y-1">
                  <Label>
                    {messages.filterBuilder.advancedEditor.periodItemCount}
                  </Label>
                  <Input
                    type="number"
                    min={0}
                    step={1}
                    value={typeof value === "number" ? value : 1}
                    onChange={(event) => {
                      const count = Number(event.target.value);
                      if (!Number.isSafeInteger(count) || count < 0) return;
                      updateIntrinsicCondition((current) => {
                        if (current.operator !== "between")
                          return { ...current, value: count };
                        const values = Array.isArray(current.value)
                          ? [...current.value]
                          : [1, 3];
                        values[index] = count;
                        return {
                          ...current,
                          value: values as FilterCondition["value"],
                        };
                      });
                    }}
                  />
                </div>
              );
            },
          )}
        </div>
      ) : null}
    </>
  );
}
