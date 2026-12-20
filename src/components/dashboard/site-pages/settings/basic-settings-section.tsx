import { AutoResizer } from "@888ga/ui/auto-resizer";
import { AutoTransition } from "@888ga/ui/auto-transition";
import { Button } from "@888ga/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@888ga/ui/card";
import { Input } from "@888ga/ui/input";
import { Label } from "@888ga/ui/label";
import { OverlayScrollbar } from "@888ga/ui/overlay-scrollbar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@888ga/ui/select";
import { Spinner } from "@888ga/ui/spinner";
import {
  RiCodeLine,
  RiFileCopyLine,
  RiSave3Line,
  RiSettings3Line,
  RiShareForwardLine,
} from "@remixicon/react";

import { HighlightedCode } from "@/components/code/highlighted-code";
import type { AppMessages } from "@/lib/i18n/messages";

import { randomPublicSlug } from "./settings-model";
import { SettingsSection } from "./settings-section";

export interface BasicSettingsSectionProps {
  messages: AppMessages;
  name: string;
  setName: (value: string) => void;
  domain: string;
  setDomain: (value: string) => void;
  publicEnabled: boolean;
  setPublicEnabled: (value: boolean) => void;
  publicSlug: string;
  setPublicSlug: (value: string) => void;
  publicLink: string;
  scriptSnippet: string;
  loadingSettings: boolean;
  loadingScript: boolean;
  saving: boolean;
  savingPublicSharing: boolean;
  trackingSaving: boolean;
  transferring: boolean;
  deleting: boolean;
  hasSiteInfoChanges: boolean;
  hasPublicSharingChanges: boolean;
  handleSave: () => Promise<void>;
  handleSavePublicSharing: () => Promise<void>;
  handleCopyPublicLink: () => Promise<void>;
  handleCopyScript: () => Promise<void>;
}

export function BasicSettingsSection({
  messages,
  name,
  setName,
  domain,
  setDomain,
  publicEnabled,
  setPublicEnabled,
  publicSlug,
  setPublicSlug,
  publicLink,
  scriptSnippet,
  loadingSettings,
  loadingScript,
  saving,
  savingPublicSharing,
  trackingSaving,
  transferring,
  deleting,
  hasSiteInfoChanges,
  hasPublicSharingChanges,
  handleSave,
  handleSavePublicSharing,
  handleCopyPublicLink,
  handleCopyScript,
}: BasicSettingsSectionProps) {
  const copy = messages.siteSettings;
  return (
    <SettingsSection
      id="site-settings-basic-info"
      title={copy.sections.basic.title}
      description={copy.sections.basic.description}
    >
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiSettings3Line className="size-4" />
            {copy.editTitle}
          </CardTitle>
          <CardDescription>{copy.editSubtitle}</CardDescription>
        </CardHeader>
        <CardContent className="flex h-full flex-col">
          <form
            className="flex h-full flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="site-settings-name">{copy.nameLabel}</Label>
              <Input
                id="site-settings-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                minLength={2}
                disabled={
                  saving ||
                  trackingSaving ||
                  transferring ||
                  deleting ||
                  loadingSettings
                }
                required
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="site-settings-domain">{copy.domainLabel}</Label>
              <Input
                id="site-settings-domain"
                value={domain}
                onChange={(event) => setDomain(event.target.value)}
                minLength={3}
                disabled={
                  saving ||
                  trackingSaving ||
                  transferring ||
                  deleting ||
                  loadingSettings
                }
                required
              />
            </div>

            <Button
              type="submit"
              className="mt-auto self-start"
              disabled={
                saving ||
                trackingSaving ||
                transferring ||
                deleting ||
                loadingSettings ||
                !hasSiteInfoChanges
              }
            >
              <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                {saving ? (
                  <span
                    key="saving"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <Spinner data-icon="inline-start" />
                    {copy.saving}
                  </span>
                ) : (
                  <span
                    key="save"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <RiSave3Line data-icon="inline-start" />
                    {copy.save}
                  </span>
                )}
              </AutoTransition>
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiShareForwardLine className="size-4" />
            {copy.publicSharingTitle}
          </CardTitle>
          <CardDescription>{copy.publicSharingSubtitle}</CardDescription>
        </CardHeader>
        <CardContent className="flex h-full flex-col gap-4">
          <div className="space-y-2">
            <Label htmlFor="site-settings-public-enabled">
              {copy.publicEnabledLabel}
            </Label>
            <Select
              value={publicEnabled ? "true" : "false"}
              onValueChange={(value) => {
                const enabled = value === "true";
                setPublicEnabled(enabled);
                if (enabled && !publicSlug.trim()) {
                  setPublicSlug(randomPublicSlug());
                }
              }}
              disabled={
                saving ||
                savingPublicSharing ||
                trackingSaving ||
                transferring ||
                deleting
              }
            >
              <SelectTrigger
                id="site-settings-public-enabled"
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
            <Label htmlFor="site-settings-public-slug">
              {copy.publicSlugLabel}
            </Label>
            <Input
              id="site-settings-public-slug"
              value={publicSlug}
              placeholder={copy.publicSlugPlaceholder}
              onChange={(event) => setPublicSlug(event.target.value)}
              disabled={
                saving ||
                savingPublicSharing ||
                trackingSaving ||
                transferring ||
                deleting
              }
            />
            <p className="text-xs text-muted-foreground">
              {copy.publicSlugHint}
            </p>
          </div>

          <AutoResizer initial duration={0.24} ease={[0.22, 1, 0.36, 1]}>
            <AutoTransition
              initial={false}
              duration={0.18}
              type="fade"
              presenceMode="wait"
              transitionKey={publicEnabled ? "enabled" : "disabled"}
            >
              <div
                key={publicEnabled ? "enabled" : "disabled"}
                className="space-y-2"
              >
                <Label htmlFor="site-settings-public-link">
                  {copy.publicLinkLabel}
                </Label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id="site-settings-public-link"
                    value={publicLink}
                    placeholder={
                      publicEnabled
                        ? copy.publicLinkHint
                        : copy.publicDisabledHint
                    }
                    readOnly
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => {
                      void handleCopyPublicLink();
                    }}
                    disabled={!publicLink}
                  >
                    <RiFileCopyLine data-icon="inline-start" />
                    <span>{messages.teamManagement.publicLinks.copyLink}</span>
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  {publicEnabled
                    ? copy.publicLinkHint
                    : copy.publicDisabledHint}
                </p>
              </div>
            </AutoTransition>
          </AutoResizer>

          <Button
            type="button"
            className="mt-auto self-start"
            onClick={() => {
              void handleSavePublicSharing();
            }}
            disabled={
              saving ||
              savingPublicSharing ||
              trackingSaving ||
              transferring ||
              deleting ||
              !hasPublicSharingChanges
            }
          >
            <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
              {savingPublicSharing ? (
                <span
                  key="saving-public-sharing"
                  className="inline-flex items-center gap-[var(--button-content-gap)]"
                >
                  <Spinner data-icon="inline-start" />
                  {copy.saving}
                </span>
              ) : (
                <span
                  key="save-public-sharing"
                  className="inline-flex items-center gap-[var(--button-content-gap)]"
                >
                  <RiSave3Line data-icon="inline-start" />
                  {copy.save}
                </span>
              )}
            </AutoTransition>
          </Button>
        </CardContent>
      </Card>

      <Card className="h-full lg:col-span-2">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiCodeLine className="size-4" />
            {copy.scriptTitle}
          </CardTitle>
          <CardDescription>{copy.scriptSubtitle}</CardDescription>
        </CardHeader>
        <CardContent className="flex h-full flex-col gap-3">
          <p className="text-xs text-muted-foreground">{copy.scriptHint}</p>
          <div className="border bg-muted/30 p-3">
            {loadingScript ? (
              <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                <Spinner className="size-4" />
                {copy.loadingScript}
              </div>
            ) : (
              <OverlayScrollbar
                axis="horizontal"
                className="text-xs leading-relaxed text-foreground"
                contentClassName="w-max min-w-full"
              >
                {scriptSnippet ? (
                  <HighlightedCode
                    source={scriptSnippet}
                    className="font-mono whitespace-pre"
                  />
                ) : (
                  <code className="font-mono whitespace-pre">
                    {copy.scriptUnavailable}
                  </code>
                )}
              </OverlayScrollbar>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            className="mt-auto self-start"
            onClick={() => {
              void handleCopyScript();
            }}
            disabled={loadingScript || !scriptSnippet}
          >
            <RiFileCopyLine data-icon="inline-start" />
            <span>{copy.copyScript}</span>
          </Button>
        </CardContent>
      </Card>
    </SettingsSection>
  );
}
