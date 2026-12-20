import { AutoTransition } from "@888ga/ui/auto-transition";
import { Button } from "@888ga/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@888ga/ui/card";
import { Label } from "@888ga/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@888ga/ui/select";
import { Spinner } from "@888ga/ui/spinner";
import { RiGlobalLine, RiSave3Line, RiTestTubeLine } from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";

import { SettingsSection } from "./settings-section";

export interface ProtectionSettingsSectionProps {
  messages: AppMessages;
  loadingSettings: boolean;
  botProtectionEnabled: boolean;
  setBotProtectionEnabled: (value: boolean) => void;
  hostingProxyBlockingEnabled: boolean;
  setHostingProxyBlockingEnabled: (value: boolean) => void;
  saving: boolean;
  savingBotProtection: boolean;
  savingHostingProxyBlocking: boolean;
  trackingSaving: boolean;
  transferring: boolean;
  deleting: boolean;
  hasBotProtectionChanges: boolean;
  hasHostingProxyBlockingChanges: boolean;
  handleSaveBotProtection: () => Promise<void>;
  handleSaveHostingProxyBlocking: () => Promise<void>;
}

export function ProtectionSettingsSection({
  messages,
  loadingSettings,
  botProtectionEnabled,
  setBotProtectionEnabled,
  hostingProxyBlockingEnabled,
  setHostingProxyBlockingEnabled,
  saving,
  savingBotProtection,
  savingHostingProxyBlocking,
  trackingSaving,
  transferring,
  deleting,
  hasBotProtectionChanges,
  hasHostingProxyBlockingChanges,
  handleSaveBotProtection,
  handleSaveHostingProxyBlocking,
}: ProtectionSettingsSectionProps) {
  const copy = messages.siteSettings;
  return (
    <SettingsSection
      id="site-settings-protection"
      title={copy.sections.protection.title}
      description={copy.sections.protection.description}
    >
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiTestTubeLine className="size-4" />
            {copy.botProtectionEnabledLabel}
          </CardTitle>
          <CardDescription>{copy.botProtectionEnabledHint}</CardDescription>
        </CardHeader>
        <CardContent className="flex h-full flex-col gap-4">
          {loadingSettings ? (
            <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              {copy.loadingSettings}
            </div>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="site-settings-bot-protection">
              {copy.botProtectionEnabledLabel}
            </Label>
            <Select
              value={botProtectionEnabled ? "true" : "false"}
              onValueChange={(value) => {
                setBotProtectionEnabled(value === "true");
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
                id="site-settings-bot-protection"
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
          <Button
            type="button"
            className="mt-auto self-start"
            onClick={() => {
              void handleSaveBotProtection();
            }}
            disabled={
              saving ||
              trackingSaving ||
              transferring ||
              deleting ||
              loadingSettings ||
              !hasBotProtectionChanges
            }
          >
            <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
              {savingBotProtection ? (
                <span
                  key="saving-bot-protection"
                  className="inline-flex items-center gap-[var(--button-content-gap)]"
                >
                  <Spinner data-icon="inline-start" />
                  {copy.savingTracking}
                </span>
              ) : (
                <span
                  key="save-bot-protection"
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
            <RiGlobalLine className="size-4" />
            {copy.hostingProxyBlockingEnabledLabel}
          </CardTitle>
          <CardDescription>
            {copy.hostingProxyBlockingEnabledHint}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex h-full flex-col gap-4">
          {loadingSettings ? (
            <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              {copy.loadingSettings}
            </div>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="site-settings-hosting-proxy-blocking">
              {copy.hostingProxyBlockingEnabledLabel}
            </Label>
            <Select
              value={hostingProxyBlockingEnabled ? "true" : "false"}
              onValueChange={(value) => {
                setHostingProxyBlockingEnabled(value === "true");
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
                id="site-settings-hosting-proxy-blocking"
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
          <Button
            type="button"
            className="mt-auto self-start"
            onClick={() => {
              void handleSaveHostingProxyBlocking();
            }}
            disabled={
              saving ||
              trackingSaving ||
              transferring ||
              deleting ||
              loadingSettings ||
              !hasHostingProxyBlockingChanges
            }
          >
            <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
              {savingHostingProxyBlocking ? (
                <span
                  key="saving-hosting-proxy-blocking"
                  className="inline-flex items-center gap-[var(--button-content-gap)]"
                >
                  <Spinner data-icon="inline-start" />
                  {copy.savingTracking}
                </span>
              ) : (
                <span
                  key="save-hosting-proxy-blocking"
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
  );
}
