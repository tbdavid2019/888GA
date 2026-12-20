import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@888ga/ui/alert-dialog";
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
import {
  RiArrowRightLine,
  RiCloseLine,
  RiDeleteBinLine,
} from "@remixicon/react";

import type { AppMessages } from "@/lib/i18n/messages";

import { SettingsSection } from "./settings-section";

export interface DangerSettingsSectionProps {
  messages: AppMessages;
  teams: Array<{ id: string; name: string }>;
  activeTeamId: string;
  transferTeamId: string;
  setTransferTeamId: (value: string) => void;
  deleteDialogOpen: boolean;
  setDeleteDialogOpen: (open: boolean) => void;
  saving: boolean;
  trackingSaving: boolean;
  transferring: boolean;
  deleting: boolean;
  handleTransfer: () => Promise<void>;
  handleDelete: () => Promise<void>;
}

export function DangerSettingsSection({
  messages,
  teams,
  activeTeamId,
  transferTeamId,
  setTransferTeamId,
  deleteDialogOpen,
  setDeleteDialogOpen,
  saving,
  trackingSaving,
  transferring,
  deleting,
  handleTransfer,
  handleDelete,
}: DangerSettingsSectionProps) {
  const copy = messages.siteSettings;
  return (
    <SettingsSection
      id="site-settings-danger"
      title={copy.sections.danger.title}
      description={copy.sections.danger.description}
      danger
    >
      <Card className="h-full">
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2">
            <RiArrowRightLine className="size-4" />
            {copy.transferTitle}
          </CardTitle>
          <CardDescription>{copy.transferSubtitle}</CardDescription>
        </CardHeader>
        <CardContent className="flex h-full flex-col">
          <form
            className="flex h-full flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleTransfer();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="site-settings-transfer-team">
                {copy.transferTeamLabel}
              </Label>
              <Select
                value={transferTeamId}
                onValueChange={setTransferTeamId}
                disabled={saving || trackingSaving || transferring || deleting}
              >
                <SelectTrigger
                  id="site-settings-transfer-team"
                  className="w-full"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {teams.map((team) => (
                    <SelectItem key={team.id} value={team.id}>
                      {team.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <Button
              type="submit"
              className="mt-auto self-start"
              disabled={
                saving ||
                trackingSaving ||
                transferring ||
                deleting ||
                transferTeamId === activeTeamId
              }
            >
              <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                {transferring ? (
                  <span
                    key="transferring"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <Spinner data-icon="inline-start" />
                    {copy.transferring}
                  </span>
                ) : (
                  <span
                    key="transfer"
                    className="inline-flex items-center gap-[var(--button-content-gap)]"
                  >
                    <RiArrowRightLine data-icon="inline-start" />
                    {copy.transfer}
                  </span>
                )}
              </AutoTransition>
            </Button>
          </form>
        </CardContent>
      </Card>

      <AlertDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (deleting) return;
          setDeleteDialogOpen(open);
        }}
      >
        <Card className="h-full border-destructive/40">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiDeleteBinLine className="size-4" />
              {copy.deleteTitle}
            </CardTitle>
            <CardDescription>{copy.deleteSubtitle}</CardDescription>
          </CardHeader>
          <CardContent className="flex h-full items-end">
            <AlertDialogTrigger asChild>
              <Button
                type="button"
                variant="destructive"
                disabled={saving || trackingSaving || transferring || deleting}
              >
                <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                  {deleting ? (
                    <span
                      key="deleting"
                      className="inline-flex items-center gap-[var(--button-content-gap)]"
                    >
                      <Spinner data-icon="inline-start" />
                      {copy.deleting}
                    </span>
                  ) : (
                    <span
                      key="delete"
                      className="inline-flex items-center gap-[var(--button-content-gap)]"
                    >
                      <RiDeleteBinLine data-icon="inline-start" />
                      {copy.delete}
                    </span>
                  )}
                </AutoTransition>
              </Button>
            </AlertDialogTrigger>
          </CardContent>
        </Card>

        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle icon={RiDeleteBinLine}>
              {copy.deleteTitle}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {copy.deleteConfirm}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={trackingSaving || transferring || deleting}
            >
              <RiCloseLine className="size-4" />
              <span>{messages.teamSelect.cancel}</span>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={trackingSaving || transferring || deleting}
              onClick={(event) => {
                event.preventDefault();
                void handleDelete();
              }}
            >
              <AutoTransition className="inline-flex items-center gap-2">
                {deleting ? (
                  <span
                    key="deleting-dialog"
                    className="inline-flex items-center gap-2"
                  >
                    <Spinner className="size-4" />
                    {copy.deleting}
                  </span>
                ) : (
                  <span
                    key="confirm-delete"
                    className="inline-flex items-center gap-2"
                  >
                    <RiDeleteBinLine className="size-4" />
                    {copy.delete}
                  </span>
                )}
              </AutoTransition>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}
