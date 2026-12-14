import type { ElementType } from "react";
import * as productAnalyticsTooltip from "@888ga/product-ui/analytics-tooltip";
import * as productCharts from "@888ga/product-ui/charts";
import * as productDetailDrawer from "@888ga/product-ui/detail-drawer";
import * as productFunnel from "@888ga/product-ui/funnel";
import * as productGoals from "@888ga/product-ui/goals";
import * as productRealtime from "@888ga/product-ui/realtime";
import * as productSharing from "@888ga/product-ui/sharing";
import * as productSiteScopeSelector from "@888ga/product-ui/site-scope-selector";
import * as productTables from "@888ga/product-ui/tables";
import * as uiAlertDialog from "@888ga/ui/alert-dialog";
import * as uiAnimatedNumber from "@888ga/ui/animated-number";
import * as uiAppOverlay from "@888ga/ui/app-overlay";
import * as uiAsyncContent from "@888ga/ui/async-content";
import * as uiAutoResizer from "@888ga/ui/auto-resizer";
import * as uiAutoTransition from "@888ga/ui/auto-transition";
import * as uiBadge from "@888ga/ui/badge";
import * as uiBreadcrumb from "@888ga/ui/breadcrumb";
import * as uiButton from "@888ga/ui/button";
import * as uiButtonGroup from "@888ga/ui/button-group";
import * as uiCalendar from "@888ga/ui/calendar";
import * as uiCard from "@888ga/ui/card";
import * as uiChart from "@888ga/ui/chart";
import * as uiCheckbox from "@888ga/ui/checkbox";
import * as uiClickable from "@888ga/ui/clickable";
import * as uiClickableTableCell from "@888ga/ui/clickable-table-cell";
import * as uiDataTableSwitch from "@888ga/ui/data-table-switch";
import * as uiDialog from "@888ga/ui/dialog";
import * as uiDrawer from "@888ga/ui/drawer";
import * as uiDropdownMenu from "@888ga/ui/dropdown-menu";
import * as uiField from "@888ga/ui/field";
import * as uiInput from "@888ga/ui/input";
import * as uiJsonTree from "@888ga/ui/json-tree";
import * as uiLabel from "@888ga/ui/label";
import * as uiMetricSummaryGrid from "@888ga/ui/metric-summary-grid";
import * as uiOverlayScrollbar from "@888ga/ui/overlay-scrollbar";
import * as uiPageHeading from "@888ga/ui/page-heading";
import * as uiPopover from "@888ga/ui/popover";
import * as uiRadioGroup from "@888ga/ui/radio-group";
import * as uiResponsiveDialog from "@888ga/ui/responsive-dialog";
import * as uiSearchablePopover from "@888ga/ui/searchable-popover";
import * as uiSelect from "@888ga/ui/select";
import * as uiSeparator from "@888ga/ui/separator";
import * as uiSheet from "@888ga/ui/sheet";
import * as uiSidebar from "@888ga/ui/sidebar";
import * as uiSkeleton from "@888ga/ui/skeleton";
import * as uiSlider from "@888ga/ui/slider";
import * as uiSonner from "@888ga/ui/sonner";
import * as uiSpinner from "@888ga/ui/spinner";
import * as uiSwitch from "@888ga/ui/switch";
import * as uiTabbedTable from "@888ga/ui/tabbed-table";
import * as uiTable from "@888ga/ui/table";
import * as uiTableActionButton from "@888ga/ui/table-action-button";
import * as uiTabs from "@888ga/ui/tabs";
import * as uiTooltip from "@888ga/ui/tooltip";
import * as uiVerticalScrollMask from "@888ga/ui/vertical-scroll-mask";
import { RiAddLine, RiMore2Line } from "@remixicon/react";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";

export interface ComponentSourceImport {
  readonly name: string;
  readonly source: string;
  readonly memberPath?: readonly string[];
}

const sourceModules: readonly {
  readonly source: string;
  readonly exports: object;
}[] = [
  { source: "@888ga/ui/button", exports: uiButton },
  { source: "@888ga/ui/button-group", exports: uiButtonGroup },
  { source: "@888ga/ui/badge", exports: uiBadge },
  { source: "@888ga/ui/async-content", exports: uiAsyncContent },
  { source: "@888ga/ui/calendar", exports: uiCalendar },
  { source: "@888ga/ui/checkbox", exports: uiCheckbox },
  { source: "@888ga/ui/clickable", exports: uiClickable },
  { source: "@888ga/ui/field", exports: uiField },
  { source: "@888ga/ui/input", exports: uiInput },
  { source: "@888ga/ui/label", exports: uiLabel },
  { source: "@888ga/ui/radio-group", exports: uiRadioGroup },
  { source: "@888ga/ui/separator", exports: uiSeparator },
  { source: "@888ga/ui/skeleton", exports: uiSkeleton },
  { source: "@888ga/ui/slider", exports: uiSlider },
  { source: "@888ga/ui/spinner", exports: uiSpinner },
  { source: "@888ga/ui/switch", exports: uiSwitch },
  { source: "@888ga/ui/tabs", exports: uiTabs },
  { source: "@888ga/ui/breadcrumb", exports: uiBreadcrumb },
  { source: "@888ga/ui/page-heading", exports: uiPageHeading },
  { source: "@888ga/ui/chart", exports: uiChart },
  { source: "@888ga/ui/json-tree", exports: uiJsonTree },
  { source: "@888ga/ui/select", exports: uiSelect },
  {
    source: "@888ga/ui/searchable-popover",
    exports: uiSearchablePopover,
  },
  { source: "@888ga/ui/dialog", exports: uiDialog },
  { source: "@888ga/ui/popover", exports: uiPopover },
  { source: "@888ga/ui/tooltip", exports: uiTooltip },
  { source: "@888ga/ui/drawer", exports: uiDrawer },
  { source: "@888ga/ui/alert-dialog", exports: uiAlertDialog },
  { source: "@888ga/ui/dropdown-menu", exports: uiDropdownMenu },
  { source: "@888ga/ui/responsive-dialog", exports: uiResponsiveDialog },
  { source: "@888ga/ui/sheet", exports: uiSheet },
  { source: "@888ga/ui/table", exports: uiTable },
  {
    source: "@888ga/ui/clickable-table-cell",
    exports: uiClickableTableCell,
  },
  { source: "@888ga/ui/data-table-switch", exports: uiDataTableSwitch },
  {
    source: "@888ga/ui/table-action-button",
    exports: uiTableActionButton,
  },
  { source: "@888ga/ui/card", exports: uiCard },
  {
    source: "@888ga/ui/metric-summary-grid",
    exports: uiMetricSummaryGrid,
  },
  { source: "@888ga/ui/sidebar", exports: uiSidebar },
  { source: "@888ga/ui/animated-number", exports: uiAnimatedNumber },
  { source: "@888ga/ui/app-overlay", exports: uiAppOverlay },
  { source: "@888ga/ui/auto-resizer", exports: uiAutoResizer },
  { source: "@888ga/ui/auto-transition", exports: uiAutoTransition },
  { source: "@888ga/ui/overlay-scrollbar", exports: uiOverlayScrollbar },
  { source: "@888ga/ui/sonner", exports: uiSonner },
  {
    source: "@888ga/ui/vertical-scroll-mask",
    exports: uiVerticalScrollMask,
  },
  { source: "@888ga/ui/tabbed-table", exports: uiTabbedTable },
  { source: "@888ga/product-ui/goals", exports: productGoals },
  { source: "@888ga/product-ui/funnel", exports: productFunnel },
  { source: "@888ga/product-ui/realtime", exports: productRealtime },
  { source: "@888ga/product-ui/sharing", exports: productSharing },
  { source: "@888ga/product-ui/charts", exports: productCharts },
  { source: "@888ga/product-ui/tables", exports: productTables },
  {
    source: "@888ga/product-ui/detail-drawer",
    exports: productDetailDrawer,
  },
  {
    source: "@888ga/product-ui/site-scope-selector",
    exports: productSiteScopeSelector,
  },
  {
    source: "@888ga/product-ui/analytics-tooltip",
    exports: productAnalyticsTooltip,
  },
  {
    source: "recharts",
    exports: { CartesianGrid, Line, LineChart, XAxis, YAxis },
  },
  {
    source: "@remixicon/react",
    exports: { RiAddLine, RiMore2Line },
  },
];

const importsByType = new Map<ElementType, ComponentSourceImport>();

function isElementType(value: unknown): value is ElementType {
  if (typeof value === "function") return true;
  if (typeof value !== "object" || value === null) return false;

  // React forwardRef and memo components are objects, while package namespaces
  // are plain objects whose members need to be resolved as qualified exports.
  return "$$typeof" in value;
}

function registerNamespaceMembers(
  value: object,
  source: string,
  rootName: string,
  memberPath: readonly string[] = [],
  seen = new WeakSet<object>(),
) {
  if (seen.has(value)) return;
  seen.add(value);

  for (const [name, member] of Object.entries(value)) {
    const path = [...memberPath, name];
    if (isElementType(member)) {
      if (!importsByType.has(member)) {
        importsByType.set(member, { name: rootName, source, memberPath: path });
      }
    } else if (typeof member === "object" && member !== null) {
      registerNamespaceMembers(member, source, rootName, path, seen);
    }
  }
}

// Match exports by identity so production minification cannot corrupt JSX names.
// Register direct exports first, then qualified members such as Popover.Root.
for (const { source, exports } of sourceModules) {
  for (const [name, value] of Object.entries(exports)) {
    if (isElementType(value) && !importsByType.has(value)) {
      importsByType.set(value, { name, source });
    }
  }

  for (const [name, value] of Object.entries(exports)) {
    if (typeof value === "object" && value !== null && !("$$typeof" in value)) {
      registerNamespaceMembers(value, source, name);
    }
  }
}

export function resolveComponentSourceImport(
  type: ElementType,
): ComponentSourceImport | null {
  return importsByType.get(type) ?? null;
}
