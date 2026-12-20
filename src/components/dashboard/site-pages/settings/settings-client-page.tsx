import { useEffect, useMemo, useRef, useState } from "react";
import { AutoTransition } from "@888ga/ui/auto-transition";
import { Button } from "@888ga/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@888ga/ui/card";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "@888ga/ui/field";
import { Label } from "@888ga/ui/label";
import { PageHeading } from "@888ga/ui/page-heading";
import { RadioGroup, RadioGroupItem } from "@888ga/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@888ga/ui/select";
import { Slider } from "@888ga/ui/slider";
import { Spinner } from "@888ga/ui/spinner";
import {
  RiBarChartBoxLine,
  RiLinksLine,
  RiRouteLine,
  RiSave3Line,
  RiSpeedUpLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  BLOCKING_FIELD_IDS,
  type BlockingFieldId,
  type BlockingRuleSyntaxError,
  validateBlockingRules,
} from "@/lib/blocking";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { SiteData } from "@/lib/dashboard-api/client/edge";
import { navigateWithTransition } from "@/lib/page-transition";
import { useRouter } from "@/lib/router";
import {
  DEFAULT_SITE_SCRIPT_SETTINGS,
  normalizeSiteScriptSettings,
  type SiteSettingsConfig,
  type TrackingStrength,
} from "@/lib/site-settings";
import { cn } from "@/lib/utils";

import { BasicSettingsSection } from "./basic-settings-section";
import { BlockingRuleEditorCard } from "./blocking-rule-controls";
import { DangerSettingsSection } from "./danger-settings-section";
import { ProtectionSettingsSection } from "./protection-settings-section";
import {
  BLOCKING_RULE_FIELD_DEFINITIONS,
  blockingEditorLines,
  type BlockingEditorValues,
  blockingEditorValues,
  blockingRuleErrorMessage,
  formatSampleRateValue,
  postJson,
  randomPublicSlug,
  resolveSiteSlug,
  type SiteSettingsClientPageProps,
} from "./settings-model";
import { SettingsSection } from "./settings-section";
export function SettingsClientPage({
  locale,
  messages,
  teamSlug,
  activeTeamId,
  siteSlug,
  teams,
  site,
  initialData = null,
}: SiteSettingsClientPageProps) {
  const router = useRouter();
  const copy = messages.siteSettings;
  const initialTrackerSettings = normalizeSiteScriptSettings(
    initialData?.config,
  );
  const [name, setName] = useState(site.name);
  const [domain, setDomain] = useState(site.domain);
  const [publicEnabled, setPublicEnabled] = useState(
    Boolean(site.publicEnabled),
  );
  const [publicSlug, setPublicSlug] = useState(site.publicSlug || "");
  const [persistedName, setPersistedName] = useState(site.name);
  const [persistedDomain, setPersistedDomain] = useState(site.domain);
  const [persistedPublicEnabled, setPersistedPublicEnabled] = useState(
    Boolean(site.publicEnabled),
  );
  const [persistedPublicSlug, setPersistedPublicSlug] = useState(
    site.publicSlug || "",
  );
  const [saving, setSaving] = useState(false);
  const [savingPublicSharing, setSavingPublicSharing] = useState(false);
  const [savingTrackingStrength, setSavingTrackingStrength] = useState(false);
  const [savingBotProtection, setSavingBotProtection] = useState(false);
  const [savingHostingProxyBlocking, setSavingHostingProxyBlocking] =
    useState(false);
  const [savingQueryHash, setSavingQueryHash] = useState(false);
  const [savingPerformanceTracking, setSavingPerformanceTracking] =
    useState(false);
  const [savingBlockingField, setSavingBlockingField] =
    useState<BlockingFieldId | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [currentSiteSlug, setCurrentSiteSlug] = useState(siteSlug);
  const [transferTeamId, setTransferTeamId] = useState(activeTeamId);
  const [trackingStrength, setTrackingStrength] = useState<TrackingStrength>(
    initialTrackerSettings.trackingStrength,
  );
  const [botProtectionEnabled, setBotProtectionEnabled] = useState(
    initialTrackerSettings.botProtectionEnabled,
  );
  const [hostingProxyBlockingEnabled, setHostingProxyBlockingEnabled] =
    useState(initialTrackerSettings.hostingProxyBlockingEnabled);
  const [trackQueryParams, setTrackQueryParams] = useState(
    initialTrackerSettings.trackQueryParams,
  );
  const [trackHash, setTrackHash] = useState(initialTrackerSettings.trackHash);
  const [ignoreDoNotTrack, setIgnoreDoNotTrack] = useState(
    initialTrackerSettings.ignoreDoNotTrack,
  );
  const [autoTrackOutboundLinks, setAutoTrackOutboundLinks] = useState(
    initialTrackerSettings.autoTrackOutboundLinks,
  );
  const [savingAutoTracking, setSavingAutoTracking] = useState(false);
  const [performanceSampleRate, setPerformanceSampleRate] = useState(
    initialTrackerSettings.performanceSampleRate,
  );
  const [blockingInputs, setBlockingInputs] = useState<BlockingEditorValues>(
    () => blockingEditorValues(initialData?.config),
  );
  const [persistedBlockingInputs, setPersistedBlockingInputs] =
    useState<BlockingEditorValues>(() =>
      blockingEditorValues(initialData?.config),
    );
  const [persistedSettings, setPersistedSettings] = useState(
    initialTrackerSettings,
  );
  const [origin, setOrigin] = useState(initialData?.origin ?? "");
  const appliedConfigSiteIdRef = useRef<string | null>(null);
  const appliedSnippetSiteIdRef = useRef<string | null>(null);

  const hasAutoTrackingChanges =
    autoTrackOutboundLinks !== persistedSettings.autoTrackOutboundLinks;

  const trackingSaving =
    savingTrackingStrength ||
    savingBotProtection ||
    savingHostingProxyBlocking ||
    savingQueryHash ||
    savingPerformanceTracking ||
    savingBlockingField !== null ||
    savingAutoTracking;

  const hasSiteInfoChanges =
    name.trim() !== persistedName.trim() ||
    domain.trim() !== persistedDomain.trim();

  const hasPublicSharingChanges =
    publicEnabled !== persistedPublicEnabled ||
    publicSlug.trim() !== persistedPublicSlug.trim();

  const hasTrackingStrengthChanges =
    trackingStrength !== persistedSettings.trackingStrength;

  const hasBotProtectionChanges =
    botProtectionEnabled !== persistedSettings.botProtectionEnabled;

  const hasHostingProxyBlockingChanges =
    hostingProxyBlockingEnabled !==
    persistedSettings.hostingProxyBlockingEnabled;

  const hasQueryHashChanges =
    trackQueryParams !== persistedSettings.trackQueryParams ||
    trackHash !== persistedSettings.trackHash ||
    ignoreDoNotTrack !== persistedSettings.ignoreDoNotTrack;

  const normalizedPerformanceSampleRate = normalizeSiteScriptSettings({
    performanceSampleRate,
  }).performanceSampleRate;

  const hasPerformanceTrackingChanges =
    normalizedPerformanceSampleRate !== persistedSettings.performanceSampleRate;

  const blockingValidation = useMemo(
    () =>
      Object.fromEntries(
        BLOCKING_FIELD_IDS.map((field) => {
          const errors = validateBlockingRules({
            blockingRules: [
              {
                version: 2,
                data: { [field]: blockingEditorLines(blockingInputs[field]) },
              },
            ],
          }).filter((error) => error.field === field);
          return [field, errors];
        }),
      ) as unknown as Record<
        BlockingFieldId,
        readonly BlockingRuleSyntaxError[]
      >,
    [blockingInputs],
  );

  function applyTrackerSettings(raw: unknown) {
    const normalized = normalizeSiteScriptSettings(raw);
    setPersistedSettings(normalized);
    setTrackingStrength(normalized.trackingStrength);
    setBotProtectionEnabled(normalized.botProtectionEnabled);
    setHostingProxyBlockingEnabled(normalized.hostingProxyBlockingEnabled);
    setTrackQueryParams(normalized.trackQueryParams);
    setTrackHash(normalized.trackHash);
    setIgnoreDoNotTrack(normalized.ignoreDoNotTrack);
    setAutoTrackOutboundLinks(normalized.autoTrackOutboundLinks);
    setPerformanceSampleRate(normalized.performanceSampleRate);
    const nextBlockingInputs = blockingEditorValues(raw);
    setBlockingInputs(nextBlockingInputs);
    setPersistedBlockingInputs(nextBlockingInputs);
  }

  const siteConfigQuery = useQuery({
    queryKey: ["dashboard", "site-config", site.id],
    queryFn: ({ signal }) =>
      requestAdminService<SiteSettingsConfig>("site-config", {
        params: { siteId: site.id },
        signal,
      }),
    initialData: initialData?.config,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const scriptSnippetQuery = useQuery({
    queryKey: ["dashboard", "site-script-snippet", site.id],
    queryFn: async ({ signal }) => {
      const data = await requestAdminService<{
        siteId: string;
        src: string;
        snippet: string;
      }>("script-snippet", {
        params: { siteId: site.id },
        signal,
      });
      return data.snippet;
    },
    initialData: initialData?.scriptSnippet,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const loadingSettings = siteConfigQuery.isPending;
  const loadingScript = scriptSnippetQuery.isPending;
  const scriptSnippet = scriptSnippetQuery.data ?? "";

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  useEffect(() => {
    if (
      siteConfigQuery.isPending ||
      appliedConfigSiteIdRef.current === site.id
    ) {
      return;
    }
    applyTrackerSettings(siteConfigQuery.data ?? DEFAULT_SITE_SCRIPT_SETTINGS);
    appliedConfigSiteIdRef.current = site.id;
    if (siteConfigQuery.isError) toast.error(copy.toasts.settingsLoadFailed);
  }, [
    copy.toasts.settingsLoadFailed,
    site.id,
    siteConfigQuery.data,
    siteConfigQuery.isError,
    siteConfigQuery.isPending,
  ]);

  useEffect(() => {
    if (
      scriptSnippetQuery.isPending ||
      appliedSnippetSiteIdRef.current === site.id
    ) {
      return;
    }
    appliedSnippetSiteIdRef.current = site.id;
    if (scriptSnippetQuery.isError) toast.error(copy.toasts.scriptLoadFailed);
  }, [
    copy.toasts.scriptLoadFailed,
    scriptSnippetQuery.isError,
    scriptSnippetQuery.isPending,
    site.id,
  ]);

  async function handleSave() {
    if (name.trim().length < 2 || domain.trim().length < 3) {
      toast.error(copy.toasts.invalidInput);
      return;
    }
    if (!hasSiteInfoChanges) {
      return;
    }

    setSaving(true);
    try {
      const updated = await postJson<SiteData>(
        "sites",
        {
          intent: "update",
          siteId: site.id,
          name: name.trim(),
          domain: domain.trim(),
        },
        "PATCH",
      );

      setName(updated.name);
      setDomain(updated.domain);
      setPersistedName(updated.name);
      setPersistedDomain(updated.domain);
      toast.success(copy.toasts.saved);

      const nextSlug = resolveSiteSlug(updated);
      if (nextSlug !== currentSiteSlug) {
        setCurrentSiteSlug(nextSlug);
        navigateWithTransition(
          router,
          `/${locale}/app/${teamSlug}/${nextSlug}/settings`,
        );
      } else {
        router.refresh();
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSaving(false);
    }
  }

  async function handleSavePublicSharing() {
    if (!hasPublicSharingChanges) return;

    setSavingPublicSharing(true);
    try {
      const nextPublicSlug = publicEnabled
        ? publicSlug.trim() || randomPublicSlug()
        : publicSlug.trim();
      const updated = await postJson<SiteData>(
        "sites",
        {
          intent: "update",
          siteId: site.id,
          publicEnabled,
          publicSlug: nextPublicSlug || undefined,
        },
        "PATCH",
      );

      const updatedPublicEnabled = Boolean(updated.publicEnabled);
      const updatedPublicSlug = updated.publicSlug || "";
      setPublicEnabled(updatedPublicEnabled);
      setPublicSlug(updatedPublicSlug);
      setPersistedPublicEnabled(updatedPublicEnabled);
      setPersistedPublicSlug(updatedPublicSlug);
      toast.success(copy.toasts.saved);

      const nextSlug = resolveSiteSlug(updated);
      if (nextSlug !== currentSiteSlug) {
        setCurrentSiteSlug(nextSlug);
        navigateWithTransition(
          router,
          `/${locale}/app/${teamSlug}/${nextSlug}/settings`,
        );
      } else {
        router.refresh();
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingPublicSharing(false);
    }
  }

  async function persistTrackingSettings(input: Record<string, unknown>) {
    const savedSettings = await postJson<SiteSettingsConfig>("site-config", {
      siteId: site.id,
      config: input,
    });
    applyTrackerSettings(savedSettings);
    toast.success(
      `${copy.toasts.saved} ${copy.toasts.settingsPropagationHint}`,
    );
  }

  async function handleSaveTrackingStrength() {
    if (!hasTrackingStrengthChanges) return;
    setSavingTrackingStrength(true);
    try {
      await persistTrackingSettings({
        trackingStrength,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingTrackingStrength(false);
    }
  }

  async function handleSaveBotProtection() {
    if (!hasBotProtectionChanges) return;
    const pendingHostingProxyBlocking = hostingProxyBlockingEnabled;
    setSavingBotProtection(true);
    try {
      await persistTrackingSettings({
        botProtectionEnabled,
      });
      setHostingProxyBlockingEnabled(pendingHostingProxyBlocking);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingBotProtection(false);
    }
  }

  async function handleSaveHostingProxyBlocking() {
    if (!hasHostingProxyBlockingChanges) return;
    const pendingBotProtection = botProtectionEnabled;
    setSavingHostingProxyBlocking(true);
    try {
      await persistTrackingSettings({
        hostingProxyBlockingEnabled,
      });
      setBotProtectionEnabled(pendingBotProtection);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingHostingProxyBlocking(false);
    }
  }

  async function handleSaveQueryHash() {
    if (!hasQueryHashChanges) return;
    setSavingQueryHash(true);
    try {
      await persistTrackingSettings({
        trackQueryParams,
        trackHash,
        ignoreDoNotTrack,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingQueryHash(false);
    }
  }

  async function handleSaveAutoTracking() {
    if (!hasAutoTrackingChanges) return;
    setSavingAutoTracking(true);
    try {
      await persistTrackingSettings({
        autoTrackOutboundLinks,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingAutoTracking(false);
    }
  }

  async function handleSavePerformanceTracking() {
    if (!hasPerformanceTrackingChanges) return;
    setSavingPerformanceTracking(true);
    try {
      await persistTrackingSettings({
        performanceSampleRate: normalizedPerformanceSampleRate,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingPerformanceTracking(false);
    }
  }

  async function handleSaveBlockingField(field: BlockingFieldId) {
    if (blockingInputs[field] === persistedBlockingInputs[field]) return;
    const errors = blockingValidation[field];
    if (errors.length > 0) {
      toast.error(
        blockingRuleErrorMessage(
          errors[0],
          copy.blockingRulesFields[field],
          copy.blockingRulesDialogs,
        ),
      );
      return;
    }
    setSavingBlockingField(field);
    try {
      const savedSettings = await postJson<SiteSettingsConfig>("site-config", {
        siteId: site.id,
        config: {},
        blockingPatch: {
          [field]: blockingEditorLines(blockingInputs[field]),
        },
      });
      applyTrackerSettings(savedSettings);
      toast.success(
        `${copy.toasts.saved} ${copy.toasts.settingsPropagationHint}`,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.saveFailed;
      toast.error(message || copy.toasts.saveFailed);
    } finally {
      setSavingBlockingField(null);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      await postJson<{ siteId: string; teamId: string; removed: boolean }>(
        "sites",
        {
          intent: "remove",
          siteId: site.id,
        },
        "PATCH",
      );
      toast.success(copy.toasts.deleted);
      setDeleteDialogOpen(false);
      navigateWithTransition(router, `/${locale}/app/${teamSlug}`);
      router.refresh();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.deleteFailed;
      toast.error(message || copy.toasts.deleteFailed);
    } finally {
      setDeleting(false);
    }
  }

  async function handleTransfer() {
    if (!transferTeamId || transferTeamId === activeTeamId) return;

    const targetTeam = teams.find((team) => team.id === transferTeamId);
    if (!targetTeam) {
      toast.error(copy.toasts.transferFailed);
      return;
    }

    setTransferring(true);
    try {
      const updated = await postJson<SiteData>(
        "sites",
        {
          intent: "update",
          siteId: site.id,
          teamId: targetTeam.id,
        },
        "PATCH",
      );
      toast.success(copy.toasts.transferred);
      const nextSlug = resolveSiteSlug(updated);
      navigateWithTransition(
        router,
        `/${locale}/app/${targetTeam.slug}/${nextSlug}`,
      );
      router.refresh();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : copy.toasts.transferFailed;
      toast.error(message || copy.toasts.transferFailed);
    } finally {
      setTransferring(false);
    }
  }

  async function handleCopyScript() {
    if (!scriptSnippet) return;
    try {
      await navigator.clipboard.writeText(scriptSnippet);
      toast.success(copy.copiedScript);
    } catch {
      toast.error(copy.toasts.scriptLoadFailed);
    }
  }

  async function handleCopyPublicLink() {
    const link = publicLink;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      toast.success(copy.copiedLink);
    } catch {
      toast.error(copy.toasts.saveFailed);
    }
  }

  const publicLink =
    publicEnabled && publicSlug.trim() && origin
      ? `${origin}/share/${encodeURIComponent(publicSlug.trim())}`
      : "";

  return (
    <div className="space-y-6">
      <PageHeading title={copy.title} subtitle={copy.subtitle} />

      <BasicSettingsSection
        messages={messages}
        name={name}
        setName={setName}
        domain={domain}
        setDomain={setDomain}
        publicEnabled={publicEnabled}
        setPublicEnabled={setPublicEnabled}
        publicSlug={publicSlug}
        setPublicSlug={setPublicSlug}
        publicLink={publicLink}
        scriptSnippet={scriptSnippet}
        loadingSettings={loadingSettings}
        loadingScript={loadingScript}
        saving={saving}
        savingPublicSharing={savingPublicSharing}
        trackingSaving={trackingSaving}
        transferring={transferring}
        deleting={deleting}
        hasSiteInfoChanges={hasSiteInfoChanges}
        hasPublicSharingChanges={hasPublicSharingChanges}
        handleSave={handleSave}
        handleSavePublicSharing={handleSavePublicSharing}
        handleCopyPublicLink={handleCopyPublicLink}
        handleCopyScript={handleCopyScript}
      />

      <SettingsSection
        id="site-settings-tracking"
        title={copy.sections.tracking.title}
        description={copy.sections.tracking.description}
      >
        <Card className="h-full">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiBarChartBoxLine className="size-4" />
              {copy.trackingStrengthGroupTitle}
            </CardTitle>
            <CardDescription>
              {copy.trackingStrengthDescription}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col gap-4">
            {loadingSettings ? (
              <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-4" />
                {copy.loadingSettings}
              </div>
            ) : null}
            <RadioGroup
              aria-label={copy.trackingStrengthLabel}
              value={trackingStrength}
              onValueChange={(value) => {
                setTrackingStrength(value as TrackingStrength);
              }}
              disabled={
                saving ||
                trackingSaving ||
                transferring ||
                deleting ||
                loadingSettings
              }
              className="gap-2"
            >
              {[
                {
                  value: "strong" as const,
                  label: copy.trackingStrengthStrong,
                  description: copy.trackingStrengthStrongDescription,
                },
                {
                  value: "smart" as const,
                  label: copy.trackingStrengthSmart,
                  description: copy.trackingStrengthSmartDescription,
                },
                {
                  value: "weak" as const,
                  label: copy.trackingStrengthWeak,
                  description: copy.trackingStrengthWeakDescription,
                },
              ].map((item) => {
                const id = `site-settings-tracking-strength-${item.value}`;
                return (
                  <FieldLabel
                    key={item.value}
                    htmlFor={id}
                    className="cursor-pointer"
                  >
                    <Field
                      orientation="horizontal"
                      className={cn(
                        trackingStrength === item.value
                          ? "border-foreground/30 bg-muted/30"
                          : "border-border hover:bg-muted/20",
                      )}
                    >
                      <FieldContent>
                        <FieldTitle>{item.label}</FieldTitle>
                        <FieldDescription>{item.description}</FieldDescription>
                      </FieldContent>
                      <RadioGroupItem
                        id={id}
                        value={item.value}
                        className="mt-0.5"
                      />
                    </Field>
                  </FieldLabel>
                );
              })}
            </RadioGroup>
            <Button
              type="button"
              className="mt-auto self-start"
              onClick={() => {
                void handleSaveTrackingStrength();
              }}
              disabled={
                saving ||
                trackingSaving ||
                transferring ||
                deleting ||
                loadingSettings ||
                !hasTrackingStrengthChanges
              }
            >
              <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                {savingTrackingStrength ? (
                  <span
                    key="saving-strength"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <Spinner data-icon="inline-start" />
                    {copy.savingTracking}
                  </span>
                ) : (
                  <span
                    key="save-strength"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <RiSave3Line data-icon="inline-start" />
                    {copy.saveTracking}
                  </span>
                )}
              </AutoTransition>
            </Button>
          </CardContent>
        </Card>

        <Card className="h-full">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiLinksLine className="size-4" />
              {copy.queryHashGroupTitle}
            </CardTitle>
            <CardDescription>{copy.queryHashGroupDescription}</CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col gap-4">
            <div className="space-y-2">
              <Label htmlFor="site-settings-track-query">
                {copy.trackQueryParamsLabel}
              </Label>
              <Select
                value={trackQueryParams ? "true" : "false"}
                onValueChange={(value) => {
                  setTrackQueryParams(value === "true");
                }}
                disabled={
                  saving ||
                  trackingSaving ||
                  transferring ||
                  deleting ||
                  loadingSettings
                }
              >
                <SelectTrigger
                  id="site-settings-track-query"
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">{copy.booleanOn}</SelectItem>
                  <SelectItem value="false">{copy.booleanOff}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="site-settings-track-hash">
                {copy.trackHashLabel}
              </Label>
              <Select
                value={trackHash ? "true" : "false"}
                onValueChange={(value) => {
                  setTrackHash(value === "true");
                }}
                disabled={
                  saving ||
                  trackingSaving ||
                  transferring ||
                  deleting ||
                  loadingSettings
                }
              >
                <SelectTrigger id="site-settings-track-hash" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">{copy.booleanOn}</SelectItem>
                  <SelectItem value="false">{copy.booleanOff}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="site-settings-ignore-dnt">
                {copy.ignoreDoNotTrackLabel}
              </Label>
              <Select
                value={ignoreDoNotTrack ? "true" : "false"}
                onValueChange={(value) => {
                  setIgnoreDoNotTrack(value === "true");
                }}
                disabled={
                  saving ||
                  trackingSaving ||
                  transferring ||
                  deleting ||
                  loadingSettings
                }
              >
                <SelectTrigger id="site-settings-ignore-dnt" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">{copy.booleanOn}</SelectItem>
                  <SelectItem value="false">{copy.booleanOff}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Button
              type="button"
              className="mt-auto self-start"
              onClick={() => {
                void handleSaveQueryHash();
              }}
              disabled={
                saving ||
                trackingSaving ||
                transferring ||
                deleting ||
                loadingSettings ||
                !hasQueryHashChanges
              }
            >
              <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                {savingQueryHash ? (
                  <span
                    key="saving-query-hash"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <Spinner data-icon="inline-start" />
                    {copy.savingTracking}
                  </span>
                ) : (
                  <span
                    key="save-query-hash"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <RiSave3Line data-icon="inline-start" />
                    {copy.saveTracking}
                  </span>
                )}
              </AutoTransition>
            </Button>
          </CardContent>
        </Card>

        <Card className="h-full">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiRouteLine className="size-4" />
              {copy.autoTrackGroupTitle}
            </CardTitle>
            <CardDescription>{copy.autoTrackGroupDescription}</CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col gap-4">
            <div className="space-y-2">
              <Label htmlFor="site-settings-auto-track-outbound">
                {copy.autoTrackOutboundLinksLabel}
              </Label>
              <Select
                value={autoTrackOutboundLinks ? "true" : "false"}
                onValueChange={(value) => {
                  setAutoTrackOutboundLinks(value === "true");
                }}
                disabled={
                  saving ||
                  trackingSaving ||
                  transferring ||
                  deleting ||
                  loadingSettings
                }
              >
                <SelectTrigger
                  id="site-settings-auto-track-outbound"
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="true">{copy.booleanOn}</SelectItem>
                  <SelectItem value="false">{copy.booleanOff}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {copy.autoTrackOutboundLinksHint}
              </p>
            </div>
            <Button
              type="button"
              className="mt-auto self-start"
              onClick={() => {
                void handleSaveAutoTracking();
              }}
              disabled={
                saving ||
                trackingSaving ||
                transferring ||
                deleting ||
                loadingSettings ||
                !hasAutoTrackingChanges
              }
            >
              <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                {savingAutoTracking ? (
                  <span
                    key="saving-auto-tracking"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <Spinner data-icon="inline-start" />
                    {copy.savingTracking}
                  </span>
                ) : (
                  <span
                    key="save-auto-tracking"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <RiSave3Line data-icon="inline-start" />
                    {copy.saveTracking}
                  </span>
                )}
              </AutoTransition>
            </Button>
          </CardContent>
        </Card>

        <Card className="h-full">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiSpeedUpLine className="size-4" />
              {copy.performanceGroupTitle}
            </CardTitle>
            <CardDescription>
              {copy.performanceGroupDescription}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col gap-4">
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="site-settings-performance-sample-rate">
                  {copy.performanceSampleRateLabel}
                </Label>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatSampleRateValue(normalizedPerformanceSampleRate)}
                </span>
              </div>
              <Slider
                id="site-settings-performance-sample-rate"
                min={0}
                max={100}
                step={1}
                value={[normalizedPerformanceSampleRate]}
                onValueChange={(value) => {
                  setPerformanceSampleRate(value[0] ?? 0);
                }}
                aria-label={copy.performanceSampleRateLabel}
                disabled={
                  saving ||
                  trackingSaving ||
                  transferring ||
                  deleting ||
                  loadingSettings
                }
              />
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>0%</span>
                <span>100%</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {copy.performanceSampleRateHint}
              </p>
            </div>
            <Button
              type="button"
              className="mt-auto self-start"
              onClick={() => {
                void handleSavePerformanceTracking();
              }}
              disabled={
                saving ||
                trackingSaving ||
                transferring ||
                deleting ||
                loadingSettings ||
                !hasPerformanceTrackingChanges
              }
            >
              <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                {savingPerformanceTracking ? (
                  <span
                    key="saving-performance"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <Spinner data-icon="inline-start" />
                    {copy.savingTracking}
                  </span>
                ) : (
                  <span
                    key="save-performance"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <RiSave3Line data-icon="inline-start" />
                    {copy.saveTracking}
                  </span>
                )}
              </AutoTransition>
            </Button>
          </CardContent>
        </Card>
      </SettingsSection>

      <SettingsSection
        id="site-settings-blocking"
        title={copy.sections.blocking.title}
        description={copy.sections.blocking.description}
      >
        {BLOCKING_RULE_FIELD_DEFINITIONS.map(({ field, icon }) => (
          <BlockingRuleEditorCard
            key={field}
            field={field}
            icon={icon}
            locale={locale}
            copy={copy.blockingRulesFields[field]}
            dialogCopy={copy.blockingRulesDialogs}
            value={blockingInputs[field]}
            errors={blockingValidation[field]}
            disabled={
              saving ||
              trackingSaving ||
              transferring ||
              deleting ||
              loadingSettings
            }
            saving={savingBlockingField === field}
            changed={blockingInputs[field] !== persistedBlockingInputs[field]}
            onChange={(value) => {
              setBlockingInputs((current) => ({ ...current, [field]: value }));
            }}
            onSave={() => {
              void handleSaveBlockingField(field);
            }}
            saveLabel={copy.blockingRulesSave}
            savingLabel={copy.blockingRulesSaving}
          />
        ))}
      </SettingsSection>

      <ProtectionSettingsSection
        messages={messages}
        loadingSettings={loadingSettings}
        botProtectionEnabled={botProtectionEnabled}
        setBotProtectionEnabled={setBotProtectionEnabled}
        hostingProxyBlockingEnabled={hostingProxyBlockingEnabled}
        setHostingProxyBlockingEnabled={setHostingProxyBlockingEnabled}
        saving={saving}
        savingBotProtection={savingBotProtection}
        savingHostingProxyBlocking={savingHostingProxyBlocking}
        trackingSaving={trackingSaving}
        transferring={transferring}
        deleting={deleting}
        hasBotProtectionChanges={hasBotProtectionChanges}
        hasHostingProxyBlockingChanges={hasHostingProxyBlockingChanges}
        handleSaveBotProtection={handleSaveBotProtection}
        handleSaveHostingProxyBlocking={handleSaveHostingProxyBlocking}
      />

      <DangerSettingsSection
        messages={messages}
        teams={teams}
        activeTeamId={activeTeamId}
        transferTeamId={transferTeamId}
        setTransferTeamId={setTransferTeamId}
        deleteDialogOpen={deleteDialogOpen}
        setDeleteDialogOpen={setDeleteDialogOpen}
        saving={saving}
        trackingSaving={trackingSaving}
        transferring={transferring}
        deleting={deleting}
        handleTransfer={handleTransfer}
        handleDelete={handleDelete}
      />
    </div>
  );
}
