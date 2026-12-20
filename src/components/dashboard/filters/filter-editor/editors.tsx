import { useMemo, useState } from "react";
import { AutoResizer } from "@888ga/ui/auto-resizer";
import { Button } from "@888ga/ui/button";
import { Checkbox } from "@888ga/ui/checkbox";
import { Label } from "@888ga/ui/label";
import {
  SearchablePopover,
  SearchablePopoverContent,
  SearchablePopoverTrigger,
} from "@888ga/ui/searchable-popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@888ga/ui/select";
import {
  RiAddLine,
  RiArrowDownSLine,
  RiCheckLine,
  RiDeleteBinLine,
} from "@remixicon/react";
import { AnimatePresence, motion } from "motion/react";

import type { TimeWindow } from "@/lib/dashboard/query-state";
import {
  FILTER_ENTITY_ROOT_REGISTRY,
  filterPickerTargetForValue,
} from "@/lib/filter-contract/filter-picker-registry";
import { filterConditionEntity } from "@/lib/filter-contract/filter-registry";
import {
  analyticsFilterRegistry,
  type FilterCondition,
  type FilterDocument,
  type FilterDurationTarget,
  type FilterEntityRoot,
  type FilterExpression,
  type FilterOperator,
  type FilterScope,
  type FilterTargetExpression,
  type FilterTimeAnchorTarget,
  type FilterValue,
  type FilterValueKind,
  resolveEntityMember,
} from "@/lib/filter-contract/index";
import type { AppMessages } from "@/lib/i18n/messages";
import { formatI18nTemplate } from "@/lib/i18n/template";
import { cn } from "@/lib/utils";

import {
  createAdvancedFilterCondition,
  createFilterPickerTargetCondition,
  filterOperatorsForTarget,
  filterValueKindForTarget,
  findContextIntrinsic,
  findOccurrenceTimeTarget,
  replaceTargetReference,
  updateConditionWhere,
} from "./advanced-editor-model";
import { ConditionIntrinsicControls } from "./condition-intrinsic-controls";
import {
  dateTimeInputValueToLiteral,
  dateTimeLiteralAtLocalDayStart,
  dateTimeLiteralToInputValue,
} from "./datetime-input";
import {
  allowedFields,
  filterPickerGroups,
  isSelectablePayloadFieldType,
} from "./field-catalog";
import type {
  EditorCondition,
  EditorGroup,
  EditorNode,
  FilterPanelAudience,
} from "./model";
import {
  advancedFilterFieldValue,
  advancedFilterFieldValueForTarget,
  advancedFilterTargetKindFromField,
  emptyEditorGroup,
  firstOperator,
  VALUELESS_OPERATORS,
} from "./model";
import {
  advancedConditionForEditor,
  conditionForIntrinsic,
  currentMemberPath,
  currentMemberTarget,
  CurrentTimeValueEditor,
  durationAt,
  editorTextFromFilterValue,
  entityRootForTarget,
  isFilterTargetExpression,
  memberPathForField,
  parseAdvancedLiteral,
  sequenceStepEntity,
  timeAnchorAt,
  withOccurrenceEntity,
} from "./time-value-editor";
import {
  RangeValueInput,
  SearchablePayloadPathInput,
  SearchableValueInput,
} from "./value-inputs";

function ConditionEditor({
  audience,
  condition,
  createId,
  document,
  eventName,
  messages,
  observationOnly = false,
  entityRoot,
  onAddCondition,
  onAddGroup,
  path,
  resolvedScope,
  onChange,
  onChangeNode,
  onRemoveNode,
  onRemove,
  siteId,
  window,
}: {
  audience: FilterPanelAudience;
  condition: EditorCondition;
  createId: () => string;
  document: FilterDocument;
  eventName: string | undefined;
  messages: AppMessages;
  observationOnly?: boolean;
  entityRoot?: FilterEntityRoot;
  onAddCondition: (groupId: string, entityRoot?: FilterEntityRoot) => void;
  onAddGroup: (groupId: string, entityRoot?: FilterEntityRoot) => void;
  path: readonly number[];
  resolvedScope?: FilterScope;
  onChange: (update: (condition: EditorCondition) => EditorCondition) => void;
  onChangeNode: (id: string, update: (node: EditorNode) => EditorNode) => void;
  onRemoveNode: (id: string) => void;
  onRemove: () => void;
  siteId: string | undefined;
  window: TimeWindow | undefined;
}) {
  const advancedCondition = advancedConditionForEditor(condition);
  const advancedTarget = advancedCondition?.target;
  const nestedEntityRoot = condition.entityPredicate
    ? entityRootForTarget(advancedTarget)
    : undefined;
  const boundMemberPath =
    entityRoot && advancedCondition
      ? currentMemberPath(advancedCondition.target)
      : undefined;
  const boundMember = boundMemberPath
    ? resolveEntityMember(entityRoot!, boundMemberPath, analyticsFilterRegistry)
    : undefined;
  const advancedField = advancedCondition
    ? (boundMember?.fieldId ??
      advancedFilterFieldValueForTarget(advancedCondition.target))
    : condition.field;
  const field =
    boundMember?.fieldId ??
    (advancedCondition?.target.kind === "field"
      ? advancedCondition.target.field
      : advancedCondition?.target.kind === "event-payload" ||
          advancedCondition?.target.kind === "current-payload"
        ? "event.payload"
        : condition.field);
  const definition = analyticsFilterRegistry.get(field);
  const fields = useMemo(() => {
    return allowedFields(audience, observationOnly, entityRoot);
  }, [audience, entityRoot, observationOnly]);
  const allowedCollections = useMemo(
    () =>
      entityRoot
        ? new Set<FilterEntityRoot>(
            FILTER_ENTITY_ROOT_REGISTRY[entityRoot].collections,
          )
        : undefined,
    [entityRoot],
  );
  const operators = advancedCondition
    ? [
        ...(boundMember?.definition.operators ??
          (advancedCondition.target.kind === "current-payload"
            ? definition?.operators
            : undefined) ??
          filterOperatorsForTarget(advancedCondition.target)),
      ]
    : [...(definition?.operators ?? [])];
  const groupedFields = useMemo(
    () =>
      filterPickerGroups(fields, messages).flatMap((group) => {
        const selectableFields =
          entityRoot || observationOnly
            ? group.fields.filter((option) => {
                if (option.registeredField) return true;
                if (
                  observationOnly ||
                  !entityRoot ||
                  option.registeredTarget?.selection.kind !== "entity-root"
                ) {
                  return false;
                }
                return (
                  allowedCollections?.has(
                    option.registeredTarget.selection.entity,
                  ) ?? false
                );
              })
            : group.fields;
        return selectableFields.length > 0
          ? [{ ...group, fields: selectableFields }]
          : [];
      }),
    [allowedCollections, entityRoot, fields, messages, observationOnly],
  );
  const [fieldPickerOpen, setFieldPickerOpen] = useState(false);
  const [fieldSearch, setFieldSearch] = useState("");
  const normalizedFieldSearch = fieldSearch.trim().toLocaleLowerCase();
  const filteredFieldGroups = useMemo(
    () =>
      groupedFields.flatMap((group) => {
        const groupMatches =
          normalizedFieldSearch.length === 0 ||
          group.label.toLocaleLowerCase().includes(normalizedFieldSearch) ||
          group.key.toLocaleLowerCase().includes(normalizedFieldSearch);
        const matchingFields = groupMatches
          ? group.fields
          : group.fields.filter((field) =>
              field.searchText
                .toLocaleLowerCase()
                .includes(normalizedFieldSearch),
            );
        return matchingFields.length > 0
          ? [{ ...group, fields: matchingFields }]
          : [];
      }),
    [groupedFields, messages, normalizedFieldSearch],
  );
  const advancedFieldKind = advancedFilterTargetKindFromField(advancedField);
  const isCurrentTimeTarget = advancedFieldKind === "time";
  const intrinsicLocation = advancedTarget
    ? findContextIntrinsic(advancedTarget)
    : undefined;
  const intrinsicTarget = intrinsicLocation?.target;
  const intrinsicCondition =
    advancedCondition && intrinsicTarget
      ? conditionForIntrinsic(advancedCondition, intrinsicTarget)
      : undefined;
  const occurrenceTimeTarget = advancedTarget
    ? findOccurrenceTimeTarget(advancedTarget)
    : undefined;
  const occurrenceReducer =
    occurrenceTimeTarget?.input.kind === "reducer" &&
    ["first", "last", "nth"].includes(occurrenceTimeTarget.input.reducer)
      ? occurrenceTimeTarget.input
      : undefined;
  const sequenceStepEntities =
    intrinsicLocation?.sequence?.steps.map(sequenceStepEntity) ?? [];
  const sameFieldOptions = fields.filter((candidate) => {
    if (sequenceStepEntities.length === 0) return false;
    const entity = filterConditionEntity(candidate);
    if (!entity) return false;
    return sequenceStepEntities.every(
      (stepEntity) =>
        stepEntity !== undefined &&
        ((entity === "activity" &&
          (stepEntity === "event" || stepEntity === "page")) ||
          entity === stepEntity),
    );
  });
  const samePayloadAllowed =
    sequenceStepEntities.length > 0 &&
    sequenceStepEntities.every((entity) => entity === "event");
  const selectedPickerField = groupedFields
    .flatMap((group) => group.fields)
    .find((pickerField) => pickerField.value === advancedField);
  const selectedFieldLabel =
    selectedPickerField?.label ??
    (advancedFieldKind
      ? messages.filterBuilder.advancedEditor.targetKinds[advancedFieldKind]
      : advancedField);
  const operator = advancedCondition?.operator ?? condition.operator;
  const needsValue = !VALUELESS_OPERATORS.has(operator);
  const isPayload = field === "event.payload";
  const valueDisabled = isPayload && !condition.payloadPath.trim();
  const advancedValue = advancedCondition?.value;
  const valueIsExpression = isFilterTargetExpression(advancedValue);
  const literalValue = advancedCondition
    ? valueIsExpression
      ? undefined
      : (advancedValue as FilterValue | readonly FilterValue[] | undefined)
    : condition.value;
  const listValues = Array.isArray(literalValue)
    ? literalValue
    : condition.listValues;
  const scalarValue = Array.isArray(literalValue)
    ? literalValue[0]
    : literalValue;
  const scalarKind =
    typeof scalarValue === "number"
      ? "number"
      : typeof scalarValue === "boolean"
        ? "boolean"
        : condition.scalarKind;
  const editorValueKind: FilterValueKind = advancedTarget
    ? (boundMember?.definition.valueKind ??
      (advancedTarget.kind === "current-payload"
        ? (definition?.valueKind ?? "json-scalar")
        : filterValueKindForTarget(advancedTarget)))
    : isPayload
      ? scalarKind
      : (definition?.valueKind ?? "string");
  const valueText = advancedCondition
    ? literalValue === undefined
      ? ""
      : editorValueKind === "datetime"
        ? (Array.isArray(literalValue) ? literalValue : [literalValue])
            .map((value) =>
              dateTimeLiteralToInputValue(value, window?.timeZone),
            )
            .join(", ")
        : editorTextFromFilterValue(literalValue)
    : condition.valueText;
  const controlCondition: EditorCondition = advancedCondition
    ? {
        ...condition,
        field,
        operator,
        value: literalValue,
        listValues,
        valueText,
        scalarKind,
        valueDirty: false,
      }
    : condition;
  const valueIsBoolean =
    needsValue &&
    ((advancedTarget
      ? editorValueKind === "boolean"
      : definition?.valueKind === "boolean") ||
      (isPayload && scalarKind === "boolean"));
  const valueIsNumber =
    (advancedTarget
      ? editorValueKind === "number"
      : definition?.valueKind === "number") ||
    (isPayload && scalarKind === "number");
  const valueIsRange = operator === "between";
  const patchAdvanced = (update: Partial<FilterCondition>) => {
    if (!advancedCondition) return;
    onChange((current) => ({
      ...current,
      advancedExpression: { ...advancedCondition, ...update },
      advancedText: undefined,
    }));
  };
  const patchAdvancedExpression = (
    update: (expression: FilterExpression) => FilterExpression,
  ) => {
    if (!advancedCondition) return;
    onChange((current) => ({
      ...current,
      advancedExpression: update(advancedCondition),
      advancedText: undefined,
    }));
  };
  const replaceAdvancedTarget = (
    target: FilterTargetExpression,
    replacement: FilterTargetExpression,
  ) =>
    patchAdvancedExpression((expression) =>
      replaceTargetReference(expression, target, replacement),
    );
  const updateIntrinsicCondition = (
    update: (current: FilterCondition) => FilterCondition,
  ) => {
    if (!advancedCondition || !intrinsicTarget) return;
    patchAdvancedExpression((expression) =>
      updateConditionWhere(
        expression,
        (candidate) =>
          candidate.target === intrinsicTarget ||
          (intrinsicTarget.context === "period" &&
            intrinsicTarget.intrinsic === "items" &&
            candidate.target.kind === "reducer" &&
            candidate.target.reducer === "count" &&
            candidate.target.input === intrinsicTarget),
        update,
      ),
    );
  };
  const setIntrinsicDuration = (
    index: number,
    update: Partial<FilterDurationTarget>,
  ) => {
    if (!intrinsicCondition) return;
    updateIntrinsicCondition((current) => {
      const currentValue = current.value;
      const values = Array.isArray(currentValue)
        ? [...currentValue]
        : [currentValue];
      const old = durationAt(currentValue, index);
      values[index] = { ...old, ...update, kind: "duration" };
      return {
        ...current,
        value:
          current.operator === "between"
            ? (values as FilterCondition["value"])
            : values[0],
      };
    });
  };

  const setField = (field: string) => {
    const registeredTarget = filterPickerTargetForValue(field);
    const advancedTargetKind = advancedFilterTargetKindFromField(field);
    if (entityRoot && !registeredTarget && !advancedTargetKind) {
      const fieldDefinition = analyticsFilterRegistry.get(field);
      const memberPath = memberPathForField(field);
      const resolvedMember = resolveEntityMember(
        entityRoot,
        memberPath,
        analyticsFilterRegistry,
      );
      if (!fieldDefinition || !resolvedMember) return;
      const operator = firstOperator(fieldDefinition);
      const target: FilterTargetExpression =
        field === "event.payload" && entityRoot === "event"
          ? { kind: "current-payload", path: "" as never }
          : currentMemberTarget(memberPath);
      onChange((current) => ({
        ...current,
        field,
        operator,
        value: undefined,
        listValues: undefined,
        valueText: "",
        scalarKind: "string",
        valueDirty: false,
        payloadPath: "",
        advancedExpression: { kind: "condition", target, operator },
        entityPredicate: undefined,
        advancedText: undefined,
      }));
      return;
    }
    if (registeredTarget || advancedTargetKind || field === "__advanced__") {
      const nextCondition = registeredTarget
        ? createFilterPickerTargetCondition(
            registeredTarget.selection,
            audience,
          )
        : createAdvancedFilterCondition(
            advancedTargetKind ?? "reducer",
            audience,
          );
      const selectedEntityRoot =
        registeredTarget?.selection.kind === "entity-root"
          ? registeredTarget.selection.entity
          : undefined;
      const nextValue = isFilterTargetExpression(nextCondition.value)
        ? undefined
        : (nextCondition.value as
            FilterValue | readonly FilterValue[] | undefined);
      const isNextTimeTarget =
        advancedTargetKind === "time" ||
        (registeredTarget?.selection.kind === "target" &&
          registeredTarget.selection.targetKind === "time");
      const defaultValue = isNextTimeTarget
        ? dateTimeLiteralAtLocalDayStart(window?.timeZone)
        : nextValue;
      const defaultScalar = Array.isArray(defaultValue)
        ? defaultValue[0]
        : defaultValue;
      onChange((current) => ({
        ...current,
        field:
          registeredTarget || advancedTargetKind
            ? field
            : advancedFilterFieldValue("reducer"),
        operator: nextCondition.operator,
        value: defaultValue,
        listValues: Array.isArray(defaultValue) ? defaultValue : undefined,
        valueText:
          defaultValue === undefined
            ? ""
            : isNextTimeTarget
              ? dateTimeLiteralToInputValue(defaultValue, window?.timeZone)
              : editorTextFromFilterValue(defaultValue),
        scalarKind:
          typeof defaultScalar === "number"
            ? "number"
            : typeof defaultScalar === "boolean"
              ? "boolean"
              : "string",
        valueDirty: false,
        payloadPath: "",
        advancedExpression: isNextTimeTarget
          ? { ...nextCondition, value: defaultValue }
          : nextCondition,
        entityPredicate: selectedEntityRoot
          ? emptyEditorGroup(createId)
          : undefined,
        advancedText: undefined,
      }));
      return;
    }
    const nextDefinition = analyticsFilterRegistry.get(field);
    if (!nextDefinition) return;
    onChange((current) => {
      const {
        advancedExpression: _advancedExpression,
        entityPredicate: _entityPredicate,
        advancedText: _advancedText,
        ...basic
      } = current;
      return {
        ...basic,
        field,
        payloadPath: "",
        operator: firstOperator(nextDefinition),
        value: undefined,
        listValues: undefined,
        valueText: "",
        scalarKind: "string",
        valueDirty: true,
      };
    });
  };

  const setOperator = (operator: string) => {
    if (!operators.includes(operator as FilterOperator)) return;
    if (advancedCondition) {
      const nextOperator = operator as FilterOperator;
      if (advancedFieldKind === "time") {
        const now = Date.now();
        const today = dateTimeLiteralAtLocalDayStart(window?.timeZone, 0, now);
        const value = VALUELESS_OPERATORS.has(nextOperator)
          ? undefined
          : nextOperator === "between"
            ? [dateTimeLiteralAtLocalDayStart(window?.timeZone, -1, now), today]
            : advancedCondition.operator === "between" ||
                Array.isArray(advancedCondition.value) ||
                advancedCondition.value === undefined ||
                advancedCondition.value === ""
              ? today
              : advancedCondition.value;
        patchAdvanced({ operator: nextOperator, value });
        return;
      }
      if (occurrenceTimeTarget && needsValue) {
        const firstAnchor = timeAnchorAt(advancedCondition.value, 0);
        patchAdvanced({
          operator: nextOperator,
          value: VALUELESS_OPERATORS.has(nextOperator)
            ? undefined
            : nextOperator === "between"
              ? [firstAnchor, timeAnchorAt(advancedCondition.value, 1)]
              : firstAnchor,
        });
        return;
      }
      patchAdvanced({
        operator: nextOperator,
        ...(VALUELESS_OPERATORS.has(nextOperator) ? { value: undefined } : {}),
      });
      return;
    }
    onChange((current) => ({
      ...current,
      operator: operator as FilterOperator,
      value: VALUELESS_OPERATORS.has(operator as FilterOperator)
        ? undefined
        : current.value,
      valueDirty: !VALUELESS_OPERATORS.has(operator as FilterOperator),
    }));
  };

  const setValue = (value: FilterCondition["value"]) => {
    if (advancedCondition) {
      patchAdvanced({ value });
      return;
    }
    if (
      value === undefined ||
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      (Array.isArray(value) &&
        value.every(
          (item) =>
            item === null ||
            ["string", "number", "boolean"].includes(typeof item),
        ))
    ) {
      onChange((current) => ({
        ...current,
        value: value as FilterValue | readonly FilterValue[] | undefined,
        listValues: Array.isArray(value)
          ? (value as readonly FilterValue[])
          : undefined,
        valueText:
          value === undefined
            ? ""
            : editorTextFromFilterValue(
                value as FilterValue | readonly FilterValue[],
              ),
        valueDirty: true,
      }));
    }
  };

  const setValueText = (nextValueText: string) => {
    if (advancedCondition) {
      const scalar = (raw: string) =>
        editorValueKind === "datetime"
          ? dateTimeInputValueToLiteral(raw.trim(), window?.timeZone)
          : parseAdvancedLiteral(raw.trim(), editorValueKind, scalarKind);
      const values =
        valueIsRange || operator === "in" || operator === "notIn"
          ? nextValueText.split(",").map(scalar)
          : undefined;
      patchAdvanced({
        value:
          values ??
          ((nextValueText === ""
            ? undefined
            : scalar(nextValueText)) as FilterCondition["value"]),
      });
      return;
    }
    onChange((current) => ({
      ...current,
      valueText: nextValueText,
      valueDirty: true,
    }));
  };

  const setCurrentTimeValue = (value: FilterCondition["value"]) => {
    patchAdvanced({ value });
  };

  const replaceOccurrenceInput = (input: FilterTargetExpression) => {
    if (!occurrenceTimeTarget) return;
    replaceAdvancedTarget(occurrenceTimeTarget, {
      ...occurrenceTimeTarget,
      input,
    });
  };
  const setOccurrenceReducer = (reducer: "first" | "last" | "nth") => {
    if (!occurrenceReducer) return;
    const { index, ...base } = occurrenceReducer;
    const next: FilterTargetExpression = {
      ...base,
      reducer,
      ...(reducer === "nth" ? { index: index ?? 1 } : {}),
    };
    replaceOccurrenceInput(next);
  };
  const setOccurrenceEntity = (entity: "event" | "page") => {
    if (!occurrenceReducer) return;
    replaceOccurrenceInput({
      ...occurrenceReducer,
      input: withOccurrenceEntity(occurrenceReducer.input, entity),
    });
  };
  const setOccurrenceIndex = (raw: string) => {
    if (!occurrenceReducer || !Number.isSafeInteger(Number(raw))) return;
    const index = Math.max(1, Number(raw));
    replaceOccurrenceInput({ ...occurrenceReducer, reducer: "nth", index });
  };
  const setOccurrenceAnchor = (
    index: number,
    update: (anchor: FilterTimeAnchorTarget) => FilterTimeAnchorTarget,
  ) => {
    if (!advancedCondition || !occurrenceTimeTarget) return;
    const current = advancedCondition.value;
    const first = timeAnchorAt(current, 0);
    if (operator === "between") {
      const second = timeAnchorAt(current, 1);
      const anchors: [FilterTimeAnchorTarget, FilterTimeAnchorTarget] = [
        first,
        second,
      ];
      anchors[index] = update(anchors[index]!);
      patchAdvanced({ value: anchors });
    } else {
      patchAdvanced({ value: update(first) });
    }
  };

  return (
    <div className="grid gap-2 border-l border-border pl-3 pb-3 sm:grid-cols-2">
      <div className="text-xs font-medium text-muted-foreground sm:col-span-2">
        {formatI18nTemplate(messages.filterBuilder.condition, {
          index: path.join("."),
        })}
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-2 sm:col-span-2 sm:grid-cols-2">
        <div className="min-w-0 space-y-2">
          <SearchablePopover
            open={fieldPickerOpen}
            onOpenChange={(open) => {
              setFieldPickerOpen(open);
              if (open) setFieldSearch("");
            }}
          >
            <SearchablePopoverTrigger asChild>
              <Button
                type="button"
                variant="outline"
                className="h-8 w-full justify-between border-input bg-transparent py-2 pr-2 pl-2.5 text-xs font-normal whitespace-nowrap dark:bg-input/30"
              >
                <span className="min-w-0 truncate text-left">
                  {selectedFieldLabel}
                </span>
                <RiArrowDownSLine
                  data-icon="inline-end"
                  className="shrink-0 text-muted-foreground"
                />
              </Button>
            </SearchablePopoverTrigger>
            <SearchablePopoverContent
              align="start"
              sideOffset={4}
              searchValue={fieldSearch}
              searchPlaceholder={messages.common.search}
              searchInputProps={{ autoFocus: true }}
              resultsMaxHeight="18rem"
              onSearchValueChange={setFieldSearch}
            >
              <div>
                {filteredFieldGroups.map((group, index) => (
                  <div key={group.key}>
                    {index > 0 ? (
                      <div
                        role="separator"
                        className="pointer-events-none -mx-1 h-px bg-border"
                      />
                    ) : null}
                    <div className="px-2 py-2 text-xs text-muted-foreground">
                      {group.label}
                    </div>
                    {group.fields.map((pickerField) => (
                      <button
                        key={pickerField.value}
                        type="button"
                        aria-pressed={advancedField === pickerField.value}
                        className="relative flex w-full cursor-default items-center gap-2 rounded-none py-2 pr-8 pl-2 text-left text-xs outline-hidden transition-colors select-none hover:bg-accent hover:text-accent-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                        onClick={() => {
                          setField(pickerField.value);
                          setFieldSearch("");
                          setFieldPickerOpen(false);
                        }}
                      >
                        <span className="pointer-events-none absolute right-2 flex size-4 items-center justify-center">
                          {advancedField === pickerField.value ? (
                            <RiCheckLine className="pointer-events-none" />
                          ) : null}
                        </span>
                        <span className="min-w-0 truncate">
                          {pickerField.label}
                        </span>
                      </button>
                    ))}
                  </div>
                ))}
                {filteredFieldGroups.length === 0 ? (
                  <div className="px-3 py-4 text-center text-xs text-muted-foreground">
                    {messages.common.noData}
                  </div>
                ) : null}
              </div>
            </SearchablePopoverContent>
          </SearchablePopover>
        </div>
        <div className="min-w-0 space-y-2">
          <Select value={operator} onValueChange={setOperator}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {operators.map((operator) => (
                <SelectItem key={operator} value={operator}>
                  {messages.filterBuilder.operatorLabels[operator] ?? operator}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {needsValue && isCurrentTimeTarget && advancedCondition ? (
        <CurrentTimeValueEditor
          operator={operator}
          value={advancedCondition.value}
          timeZone={window?.timeZone}
          messages={messages}
          onChange={setCurrentTimeValue}
        />
      ) : null}

      <ConditionIntrinsicControls
        messages={messages}
        occurrenceTimeTarget={occurrenceTimeTarget}
        occurrenceReducer={occurrenceReducer}
        intrinsicTarget={intrinsicTarget}
        intrinsicLocation={intrinsicLocation}
        intrinsicCondition={intrinsicCondition}
        advancedCondition={advancedCondition}
        sameFieldOptions={sameFieldOptions}
        samePayloadAllowed={samePayloadAllowed}
        operator={operator}
        needsValue={needsValue}
        setOccurrenceReducer={setOccurrenceReducer}
        setOccurrenceEntity={setOccurrenceEntity}
        setOccurrenceIndex={setOccurrenceIndex}
        setOccurrenceAnchor={setOccurrenceAnchor}
        replaceAdvancedTarget={replaceAdvancedTarget}
        updateIntrinsicCondition={updateIntrinsicCondition}
        setIntrinsicDuration={setIntrinsicDuration}
      />

      {isPayload ? (
        <div className="space-y-2 sm:col-span-2">
          <SearchablePayloadPathInput
            condition={condition}
            document={document}
            eventName={eventName}
            messages={messages}
            needsValue={needsValue}
            resolvedScope={resolvedScope}
            siteId={siteId}
            window={window}
            onChange={(payloadPath) => {
              onChange((current) => ({
                ...current,
                payloadPath,
                ...(advancedCondition?.target.kind === "event-payload" ||
                advancedCondition?.target.kind === "current-payload"
                  ? {
                      advancedExpression: {
                        ...advancedCondition,
                        target: {
                          ...advancedCondition.target,
                          path: payloadPath as never,
                        },
                        value: undefined,
                      },
                      advancedText: undefined,
                    }
                  : {}),
              }));
            }}
            onSelect={(field) => {
              onChange((current) => ({
                ...current,
                payloadPath: field.path,
                ...(isSelectablePayloadFieldType(field.valueType)
                  ? {
                      scalarKind: field.valueType,
                      value: undefined,
                      listValues: undefined,
                      valueText: "",
                      valueDirty: true,
                    }
                  : {}),
                ...(advancedCondition?.target.kind === "event-payload" ||
                advancedCondition?.target.kind === "current-payload"
                  ? {
                      advancedExpression: {
                        ...advancedCondition,
                        target: {
                          ...advancedCondition.target,
                          path: field.path as never,
                        },
                        value: undefined,
                      },
                      advancedText: undefined,
                    }
                  : {}),
              }));
            }}
          />
        </div>
      ) : null}

      {isPayload && needsValue ? (
        <div className="space-y-2">
          <Select
            value={controlCondition.scalarKind}
            onValueChange={(value) => {
              if (
                value !== "string" &&
                value !== "number" &&
                value !== "boolean"
              ) {
                return;
              }
              onChange((current) => ({
                ...current,
                scalarKind: value,
                value: undefined,
                listValues: undefined,
                valueText: "",
                valueDirty: true,
              }));
            }}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="string">
                {messages.filterBuilder.valueKinds.string}
              </SelectItem>
              <SelectItem value="number">
                {messages.filterBuilder.valueKinds.number}
              </SelectItem>
              <SelectItem value="boolean">
                {messages.filterBuilder.valueKinds.boolean}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : null}

      {needsValue &&
      !isCurrentTimeTarget &&
      !(advancedCondition && valueIsExpression) &&
      !(
        advancedTarget?.kind === "context-intrinsic" &&
        advancedTarget.intrinsic === "same"
      ) ? (
        <div className="space-y-2 sm:col-span-2">
          {valueIsBoolean ? (
            <Select
              disabled={valueDisabled}
              value={valueText || undefined}
              onValueChange={(value) => setValue(value === "true")}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder={messages.filterBuilder.valueUnset} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="true">
                  {messages.filterBuilder.booleanTrue}
                </SelectItem>
                <SelectItem value="false">
                  {messages.filterBuilder.booleanFalse}
                </SelectItem>
              </SelectContent>
            </Select>
          ) : valueIsRange ? (
            <RangeValueInput
              condition={controlCondition}
              disabled={valueDisabled}
              inputMode={valueIsNumber ? "decimal" : undefined}
              messages={messages}
              numberMetadata={definition?.number}
              numberUnit={valueIsNumber ? definition?.unit : undefined}
              onChange={setValueText}
            />
          ) : (
            <SearchableValueInput
              condition={controlCondition}
              disabled={valueDisabled}
              document={document}
              eventName={eventName}
              messages={messages}
              siteId={siteId}
              resolvedScope={resolvedScope}
              valueKind={editorValueKind}
              window={window}
              onChange={setValueText}
              onListChange={setValue}
            />
          )}
        </div>
      ) : null}

      {condition.entityPredicate && nestedEntityRoot ? (
        <div className="sm:col-span-2 min-w-0 border-l-2 border-primary/20 pl-3 pt-1">
          <GroupEditor
            audience={audience}
            createId={createId}
            document={document}
            entityRoot={nestedEntityRoot}
            eventName={eventName}
            group={condition.entityPredicate}
            isRoot
            messages={messages}
            observationOnly={observationOnly}
            path={path}
            resolvedScope={resolvedScope}
            onAddCondition={onAddCondition}
            onAddGroup={onAddGroup}
            onChange={onChangeNode}
            onRemove={onRemoveNode}
            siteId={siteId}
            window={window}
          />
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-3 sm:col-span-2">
        <label className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            checked={condition.negated}
            onCheckedChange={(checked) => {
              onChange((current) => ({
                ...current,
                negated: checked === true,
                notCount: checked === true ? 1 : 0,
              }));
            }}
          />
          {messages.filterBuilder.invertCondition}
        </label>
        <Button
          type="button"
          variant="outline"
          className="shrink-0"
          aria-label={messages.teamManagement.notifications.removeCondition}
          onClick={onRemove}
        >
          <RiDeleteBinLine />
          <span className="sr-only">
            {messages.teamManagement.notifications.removeCondition}
          </span>
        </Button>
      </div>
    </div>
  );
}
export function GroupEditor({
  audience,
  createId,
  document,
  entityRoot,
  eventName,
  group,
  isRoot,
  messages,
  observationOnly = false,
  path,
  resolvedScope,
  onAddCondition,
  onAddGroup,
  onChange,
  onRemove,
  siteId,
  window,
}: {
  audience: FilterPanelAudience;
  createId: () => string;
  document: FilterDocument;
  entityRoot?: FilterEntityRoot;
  eventName: string | undefined;
  group: EditorGroup;
  isRoot: boolean;
  messages: AppMessages;
  observationOnly?: boolean;
  path: readonly number[];
  resolvedScope?: FilterScope;
  onAddCondition: (groupId: string, entityRoot?: FilterEntityRoot) => void;
  onAddGroup: (groupId: string, entityRoot?: FilterEntityRoot) => void;
  onChange: (id: string, update: (node: EditorNode) => EditorNode) => void;
  onRemove: (id: string) => void;
  siteId: string | undefined;
  window: TimeWindow | undefined;
}) {
  return (
    <div
      className={cn("space-y-2", isRoot ? "" : "border-l border-border pl-3")}
    >
      <div className="space-y-2">
        <div className="max-w-[15rem] space-y-2">
          <Label>{messages.filterBuilder.match}</Label>
          <Select
            value={group.combinator}
            onValueChange={(value) => {
              if (value !== "and" && value !== "or") return;
              onChange(group.id, (node) =>
                node.kind === "group" ? { ...node, combinator: value } : node,
              );
            }}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="and">
                {messages.filterBuilder.allConditions}
              </SelectItem>
              <SelectItem value="or">
                {messages.filterBuilder.anyCondition}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        {!isRoot ? (
          <div className="text-xs font-medium text-muted-foreground">
            {formatI18nTemplate(messages.filterBuilder.group, {
              index: path.join("."),
            })}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2 sm:col-span-2">
          {!isRoot ? (
            <label className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={group.negated}
                onCheckedChange={(checked) => {
                  onChange(group.id, (node) =>
                    node.kind === "group"
                      ? {
                          ...node,
                          negated: checked === true,
                          notCount: checked === true ? 1 : 0,
                        }
                      : node,
                  );
                }}
              />
              {messages.filterBuilder.exclude}
            </label>
          ) : null}
          {!isRoot ? (
            <Button
              type="button"
              variant="outline"
              className="shrink-0"
              aria-label={messages.teamManagement.notifications.removeCondition}
              onClick={() => onRemove(group.id)}
            >
              <RiDeleteBinLine />
              <span className="sr-only">
                {messages.teamManagement.notifications.removeCondition}
              </span>
            </Button>
          ) : null}
        </div>
      </div>

      <AutoResizer initial={false} duration={0.18}>
        <div className="space-y-2">
          <AnimatePresence initial={false} mode="popLayout">
            {group.children.map((child, index) => (
              <motion.div
                key={child.id}
                layout="position"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.18 }}
              >
                {child.kind === "condition" ? (
                  <ConditionEditor
                    audience={audience}
                    condition={child}
                    createId={createId}
                    document={document}
                    eventName={eventName}
                    messages={messages}
                    observationOnly={observationOnly}
                    entityRoot={entityRoot}
                    path={[...path, index + 1]}
                    resolvedScope={resolvedScope}
                    siteId={siteId}
                    window={window}
                    onChange={(update) => {
                      onChange(child.id, (node) =>
                        node.kind === "condition" ? update(node) : node,
                      );
                    }}
                    onAddCondition={onAddCondition}
                    onAddGroup={onAddGroup}
                    onChangeNode={onChange}
                    onRemoveNode={onRemove}
                    onRemove={() => onRemove(child.id)}
                  />
                ) : (
                  <GroupEditor
                    audience={audience}
                    createId={createId}
                    document={document}
                    entityRoot={entityRoot}
                    eventName={eventName}
                    group={child}
                    isRoot={false}
                    messages={messages}
                    observationOnly={observationOnly}
                    path={[...path, index + 1]}
                    resolvedScope={resolvedScope}
                    onAddCondition={onAddCondition}
                    onAddGroup={onAddGroup}
                    onChange={onChange}
                    onRemove={onRemove}
                    siteId={siteId}
                    window={window}
                  />
                )}
              </motion.div>
            ))}
            <motion.div
              key="filter-actions"
              layout="position"
              transition={{ duration: 0.18 }}
              className="flex flex-wrap gap-2"
            >
              <Button
                type="button"
                variant="outline"
                onClick={() => onAddCondition(group.id, entityRoot)}
              >
                <RiAddLine data-icon="inline-start" />
                <span>
                  {messages.teamManagement.notifications.addCondition}
                </span>
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => onAddGroup(group.id, entityRoot)}
              >
                <RiAddLine data-icon="inline-start" />
                <span>{messages.filterBuilder.addGroup}</span>
              </Button>
            </motion.div>
          </AnimatePresence>
        </div>
      </AutoResizer>
    </div>
  );
}
