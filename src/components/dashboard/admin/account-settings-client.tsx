import { useEffect, useMemo, useRef, useState } from "react";
import { AutoResizer } from "@insightflare/ui/auto-resizer";
import { AutoTransition } from "@insightflare/ui/auto-transition";
import { Badge } from "@insightflare/ui/badge";
import { Button } from "@insightflare/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import { Checkbox } from "@insightflare/ui/checkbox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
} from "@insightflare/ui/field";
import { Input } from "@insightflare/ui/input";
import { PageHeading } from "@insightflare/ui/page-heading";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@insightflare/ui/select";
import { Spinner } from "@insightflare/ui/spinner";
import {
  RiComputerLine,
  RiDeleteBinLine,
  RiGlobalLine,
  RiKey2Line,
  RiLockPasswordLine,
  RiNotification3Line,
  RiSave3Line,
  RiUserSettingsLine,
} from "@remixicon/react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

import { useReportingTimeZone } from "@/components/time-zone-provider";
import {
  buildTimeZoneOptions,
  FALLBACK_TIME_ZONE,
  formatTimeZoneOptionLabel,
  normalizeTimeZone,
  supportedTimeZones,
} from "@/lib/analytics/time-zone";
import { intlLocale } from "@/lib/dashboard/format";
import type { AccountNotificationPreferencesInitialData } from "@/lib/dashboard/management-data";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import {
  type AccountUserData,
  normalizeNotificationPreferencesData,
  type NotificationPreferencesData,
} from "@/lib/dashboard-api/client/edge";
import { isValidLocale, type Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import { useRouter } from "@/lib/router";
import {
  isPasskeySupported,
  type PasskeyItem,
  registerPasskey,
} from "@/lib/webauthn-client";

const PASSKEY_SETTINGS_COPY: Record<
  Locale,
  {
    title: string;
    description: string;
    labelPlaceholder: string;
    addButton: string;
    adding: string;
    empty: string;
    added: string;
    addFailed: string;
    deleted: string;
    deleteFailed: string;
    unsupported: string;
    lastUsed: string;
    neverUsed: string;
    deleteButton: string;
  }
> = {
  "zh-tw": {
    title: "Passkey 安全金鑰",
    description:
      "使用裝置生物辨識（Touch ID / Face ID / Windows Hello）或硬體安全金鑰進行無密碼快速登入。",
    labelPlaceholder: "裝置名稱（例如：MacBook Touch ID）",
    addButton: "新增 Passkey",
    adding: "正在註冊...",
    empty: "尚未註冊任何 Passkey。",
    added: "已新增 Passkey",
    addFailed: "註冊 Passkey 失敗",
    deleted: "已移除 Passkey",
    deleteFailed: "移除 Passkey 失敗",
    unsupported: "目前瀏覽器或環境不支援 WebAuthn Passkey。",
    lastUsed: "上次使用",
    neverUsed: "尚未使用",
    deleteButton: "移除",
  },
  zh: {
    title: "Passkey 安全密钥",
    description:
      "使用设备生物识别（Touch ID / Face ID / Windows Hello）或硬件安全密钥进行无密码快速登录。",
    labelPlaceholder: "设备名称（例如：MacBook Touch ID）",
    addButton: "添加 Passkey",
    adding: "正在注册...",
    empty: "尚未注册任何 Passkey。",
    added: "已添加 Passkey",
    addFailed: "注册 Passkey 失败",
    deleted: "已移除 Passkey",
    deleteFailed: "移除 Passkey 失败",
    unsupported: "当前浏览器或环境不支持 WebAuthn Passkey。",
    lastUsed: "上次使用",
    neverUsed: "尚未使用",
    deleteButton: "移除",
  },
  en: {
    title: "Passkeys",
    description:
      "Sign in securely without typing a password using Touch ID, Face ID, Windows Hello, or a hardware security key.",
    labelPlaceholder: "Device label (e.g. MacBook Touch ID)",
    addButton: "Add Passkey",
    adding: "Registering...",
    empty: "No passkeys registered yet.",
    added: "Passkey added",
    addFailed: "Failed to register passkey",
    deleted: "Passkey removed",
    deleteFailed: "Failed to remove passkey",
    unsupported: "WebAuthn Passkeys are not supported in this browser.",
    lastUsed: "Last used",
    neverUsed: "Never used",
    deleteButton: "Remove",
  },
  ja: {
    title: "パスキー",
    description:
      "Touch ID、Face ID、Windows Hello、またはセキュリティキーを使ってパスワードなしで安全にログインできます。",
    labelPlaceholder: "デバイス名（例: MacBook Touch ID）",
    addButton: "パスキーを追加",
    adding: "登録中...",
    empty: "登録されているパスキーはありません。",
    added: "パスキーを追加しました",
    addFailed: "パスキーの登録に失敗しました",
    deleted: "パスキーを削除しました",
    deleteFailed: "パスキーの削除に失敗しました",
    unsupported: "このブラウザは WebAuthn パスキーに対応していません。",
    lastUsed: "最終利用",
    neverUsed: "未使用",
    deleteButton: "削除",
  },
};
interface AccountSettingsClientProps {
  locale: Locale;
  messages: AppMessages;
  user: AccountUserData;
  initialData?: AccountNotificationPreferencesInitialData | null;
}
type TimeZoneMode = "browser" | "custom";
type PreferredLocale = "" | Locale;
function sameNotificationPreferences(
  left: NotificationPreferencesData | null,
  right: NotificationPreferencesData | null,
): boolean {
  if (!left || !right) return false;
  const normalizedLeft = normalizeNotificationPreferencesData(left);
  const normalizedRight = normalizeNotificationPreferencesData(right);
  return (
    normalizedLeft.inApp === normalizedRight.inApp &&
    normalizedLeft.email === normalizedRight.email &&
    normalizedLeft.webPush === normalizedRight.webPush &&
    normalizedLeft.attention.reportsCreateUnread ===
      normalizedRight.attention.reportsCreateUnread &&
    normalizedLeft.attention.milestonesCreateUnread ===
      normalizedRight.attention.milestonesCreateUnread &&
    normalizedLeft.attention.alertsCreateUnread ===
      normalizedRight.attention.alertsCreateUnread
  );
}
export function AccountSettingsClient({
  locale,
  messages,
  user,
  initialData = null,
}: AccountSettingsClientProps) {
  const copy = messages.accountSettings;
  const notificationCopy = messages.notificationCenter;
  const router = useRouter();
  const {
    timeZone,
    timeZonePreference,
    browserTimeZone,
    setTimeZonePreference,
  } = useReportingTimeZone();
  const [profileUser, setProfileUser] = useState(user);
  const [profileName, setProfileName] = useState(user.name || "");
  const [profileUsername, setProfileUsername] = useState(user.username || "");
  const [profileEmail, setProfileEmail] = useState(user.email || "");
  const [preferredLocale, setPreferredLocale] = useState<PreferredLocale>(
    user.preferredLocale || "",
  );
  const [preferredLocaleSaving, setPreferredLocaleSaving] = useState(false);
  const [profileSaving, setProfileSaving] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passkeyLabel, setPasskeyLabel] = useState("");
  const [passkeyRegistering, setPasskeyRegistering] = useState(false);
  const [passkeyDeletingId, setPasskeyDeletingId] = useState<string | null>(
    null,
  );
  const [passkeySupported, setPasskeySupported] = useState(false);
  const passkeyCopy = PASSKEY_SETTINGS_COPY[locale] ?? PASSKEY_SETTINGS_COPY.en;

  useEffect(() => {
    setPasskeySupported(isPasskeySupported());
  }, []);

  const passkeysQuery = useQuery({
    queryKey: ["dashboard", "passkeys", user.id],
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/private/passkey", {
        method: "GET",
        credentials: "include",
        signal,
      });
      const json = (await response.json()) as {
        ok?: boolean;
        data?: { passkeys?: PasskeyItem[] };
      };
      if (!response.ok || !json.ok) {
        return [] as PasskeyItem[];
      }
      return json.data?.passkeys ?? [];
    },
    enabled: typeof window !== "undefined",
  });
  const [notificationPreferences, setNotificationPreferences] =
    useState<NotificationPreferencesData | null>(
      initialData?.preferences ?? null,
    );
  const [draftNotificationPreferences, setDraftNotificationPreferences] =
    useState<NotificationPreferencesData | null>(
      initialData?.preferences ?? null,
    );
  const [notificationPreferencesSaving, setNotificationPreferencesSaving] =
    useState(false);
  const appliedNotificationPreferencesUserIdRef = useRef<string | null>(null);
  const notificationPreferencesQuery = useQuery({
    queryKey: ["dashboard", "notification-preferences", user.id],
    queryFn: ({ signal }) =>
      requestAdminService<NotificationPreferencesData>(
        "notifications/preferences",
        { signal },
      ).then(normalizeNotificationPreferencesData),
    initialData: initialData?.preferences,
    initialDataUpdatedAt: initialData?.fetchedAt,
    enabled: typeof window !== "undefined",
  });
  const notificationPreferencesLoading = notificationPreferencesQuery.isPending;
  const timeZones = useMemo(() => supportedTimeZones(), []);
  const [mode, setMode] = useState<TimeZoneMode>(
    timeZonePreference ? "custom" : "browser",
  );
  const [customTimeZone, setCustomTimeZone] = useState(
    timeZonePreference || timeZone,
  );
  const [saving, setSaving] = useState(false);
  const timeZoneOptionTimestamp = useMemo(() => Date.now(), []);
  const normalizedProfileName = profileName.trim();
  const normalizedProfileUsername = profileUsername.trim();
  const normalizedProfileEmail = profileEmail.trim();
  const profileChanged =
    normalizedProfileName !== (profileUser.name || "") ||
    normalizedProfileUsername !== profileUser.username ||
    normalizedProfileEmail !== profileUser.email;
  const canSaveProfile =
    !profileSaving &&
    profileChanged &&
    normalizedProfileUsername.length >= 3 &&
    normalizedProfileEmail.length >= 3 &&
    normalizedProfileEmail.includes("@");
  const canSavePassword =
    !passwordSaving &&
    currentPassword.length > 0 &&
    nextPassword.length >= 8 &&
    confirmPassword.length > 0;
  const canSaveNotificationPreferences =
    !notificationPreferencesLoading &&
    !notificationPreferencesSaving &&
    Boolean(draftNotificationPreferences) &&
    !sameNotificationPreferences(
      notificationPreferences,
      draftNotificationPreferences,
    );
  const selectedCustomTimeZone =
    normalizeTimeZone(customTimeZone) ||
    normalizeTimeZone(timeZone) ||
    normalizeTimeZone(browserTimeZone) ||
    FALLBACK_TIME_ZONE;
  const timeZoneOptions = useMemo(
    () =>
      buildTimeZoneOptions({
        locale: intlLocale(locale),
        supported: timeZones,
        selected: selectedCustomTimeZone,
        active: timeZone,
        browser: browserTimeZone,
        timestampMs: timeZoneOptionTimestamp,
      }),
    [
      browserTimeZone,
      locale,
      selectedCustomTimeZone,
      timeZone,
      timeZoneOptionTimestamp,
      timeZones,
    ],
  );

  useEffect(() => {
    setProfileUser(user);
    setProfileName(user.name || "");
    setProfileUsername(user.username || "");
    setProfileEmail(user.email || "");
    setPreferredLocale(user.preferredLocale || "");
  }, [user]);

  useEffect(() => {
    setMode(timeZonePreference ? "custom" : "browser");
    if (timeZonePreference) {
      setCustomTimeZone(timeZonePreference);
    } else {
      setCustomTimeZone(timeZone);
    }
  }, [timeZone, timeZonePreference]);

  useEffect(() => {
    if (
      notificationPreferencesQuery.isPending ||
      appliedNotificationPreferencesUserIdRef.current === user.id
    ) {
      return;
    }
    if (notificationPreferencesQuery.isError) {
      toast.error(notificationCopy.preferencesSaveFailed);
      appliedNotificationPreferencesUserIdRef.current = user.id;
      return;
    }
    const normalized = normalizeNotificationPreferencesData(
      notificationPreferencesQuery.data,
    );
    setNotificationPreferences(normalized);
    setDraftNotificationPreferences(normalized);
    appliedNotificationPreferencesUserIdRef.current = user.id;
  }, [
    notificationCopy.preferencesSaveFailed,
    notificationPreferencesQuery.data,
    notificationPreferencesQuery.isError,
    notificationPreferencesQuery.isPending,
    user.id,
  ]);

  const nextPreference = mode === "browser" ? "" : selectedCustomTimeZone;
  const canSavePreferredLocale =
    !preferredLocaleSaving &&
    preferredLocale !== (profileUser.preferredLocale || "");
  const canSave =
    !saving &&
    (mode === "browser" || Boolean(nextPreference)) &&
    nextPreference !== timeZonePreference;
  const sourceLabel =
    timeZonePreference.length > 0 ? copy.manualSource : copy.browserSource;
  const activeTimeZoneLabel = formatTimeZoneOptionLabel({
    locale: intlLocale(locale),
    timeZone,
    timestampMs: timeZoneOptionTimestamp,
  });
  const browserTimeZoneLabel = browserTimeZone
    ? formatTimeZoneOptionLabel({
        locale: intlLocale(locale),
        timeZone: browserTimeZone,
        timestampMs: timeZoneOptionTimestamp,
      })
    : copy.browserUnavailable;

  function applySavedUser(savedUser: AccountUserData) {
    setProfileUser(savedUser);
    setProfileName(savedUser.name || "");
    setProfileUsername(savedUser.username || "");
    setProfileEmail(savedUser.email || "");
    setPreferredLocale(savedUser.preferredLocale || "");
  }

  function updateDraftNotificationPreferences(
    patch: Omit<Partial<NotificationPreferencesData>, "attention"> & {
      attention?: Partial<NotificationPreferencesData["attention"]>;
    },
  ) {
    setDraftNotificationPreferences((current) => {
      if (!current) return current;
      const normalized = normalizeNotificationPreferencesData(current);
      return {
        ...normalized,
        ...patch,
        attention: {
          ...normalized.attention,
          ...(patch.attention ?? {}),
        },
      };
    });
  }

  async function handleProfileSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (profileSaving) return;
    if (
      normalizedProfileUsername.length < 3 ||
      !/^[a-z0-9._@-]+$/i.test(normalizedProfileUsername) ||
      normalizedProfileEmail.length < 3 ||
      !normalizedProfileEmail.includes("@")
    ) {
      toast.error(copy.invalidProfile);
      return;
    }

    setProfileSaving(true);
    try {
      const data = await requestAdminService<AccountUserData>("profile", {
        method: "POST",
        body: {
          username: normalizedProfileUsername,
          email: normalizedProfileEmail,
          name: normalizedProfileName,
        },
      });
      applySavedUser(data);
      toast.success(copy.profileSaved);
      router.refresh();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : copy.profileSaveFailed,
      );
    } finally {
      setProfileSaving(false);
    }
  }

  async function handlePasswordSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (passwordSaving) return;
    if (!currentPassword) {
      toast.error(copy.currentPasswordRequired);
      return;
    }
    if (nextPassword.length < 8) {
      toast.error(copy.passwordTooShort);
      return;
    }
    if (nextPassword !== confirmPassword) {
      toast.error(copy.passwordMismatch);
      return;
    }

    setPasswordSaving(true);
    try {
      const data = await requestAdminService<AccountUserData>("profile", {
        method: "POST",
        body: {
          currentPassword,
          password: nextPassword,
        },
      });
      applySavedUser(data);
      setCurrentPassword("");
      setNextPassword("");
      setConfirmPassword("");
      toast.success(copy.passwordSaved);
      router.refresh();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : copy.passwordSaveFailed,
      );
    } finally {
      setPasswordSaving(false);
    }
  }

  async function handleNotificationPreferencesSubmit(
    event: React.FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();
    if (!draftNotificationPreferences || notificationPreferencesSaving) return;

    setNotificationPreferencesSaving(true);
    try {
      const saved = await requestAdminService<NotificationPreferencesData>(
        "notifications/preferences",
        {
          method: "PATCH",
          body: draftNotificationPreferences,
        },
      );
      const normalized = normalizeNotificationPreferencesData(saved);
      setNotificationPreferences(normalized);
      setDraftNotificationPreferences(normalized);
      toast.success(notificationCopy.preferencesSaved);
      router.refresh();
    } catch {
      toast.error(notificationCopy.preferencesSaveFailed);
    } finally {
      setNotificationPreferencesSaving(false);
    }
  }

  async function handlePreferredLocaleSubmit(
    event: React.FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();
    if (preferredLocaleSaving) return;
    if (preferredLocale !== "" && !isValidLocale(preferredLocale)) {
      toast.error(copy.preferredLanguageSaveFailed);
      return;
    }

    setPreferredLocaleSaving(true);
    try {
      const data = await requestAdminService<AccountUserData>("profile", {
        method: "POST",
        body: { preferredLocale },
      });
      applySavedUser(data);
      toast.success(copy.preferredLanguageSaved);
      router.refresh();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : copy.preferredLanguageSaveFailed,
      );
    } finally {
      setPreferredLocaleSaving(false);
    }
  }

  async function handleTimeZoneSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (mode === "custom" && !nextPreference) {
      toast.error(copy.invalidTimeZone);
      return;
    }

    setSaving(true);
    try {
      const data = await requestAdminService<AccountUserData>("profile", {
        method: "POST",
        body: { timeZone: nextPreference },
      });
      const savedTimeZone = normalizeTimeZone(data.timeZone) || "";
      setTimeZonePreference(savedTimeZone);
      setMode(savedTimeZone ? "custom" : "browser");
      if (savedTimeZone) {
        setCustomTimeZone(savedTimeZone);
      }
      toast.success(copy.saved);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : copy.saveFailed);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      <PageHeading title={copy.title} subtitle={copy.subtitle} />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="h-full">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiUserSettingsLine className="size-4" />
              {copy.profileTitle}
            </CardTitle>
            <CardDescription>{copy.profileDescription}</CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col">
            <form
              className="flex h-full flex-col gap-5"
              onSubmit={handleProfileSubmit}
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="account-profile-name">
                    {copy.nicknameLabel}
                  </FieldLabel>
                  <Input
                    id="account-profile-name"
                    value={profileName}
                    maxLength={120}
                    autoComplete="name"
                    placeholder={copy.nicknamePlaceholder}
                    onChange={(event) => setProfileName(event.target.value)}
                    disabled={profileSaving}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="account-profile-username">
                    {copy.usernameLabel}
                  </FieldLabel>
                  <Input
                    id="account-profile-username"
                    value={profileUsername}
                    minLength={3}
                    maxLength={80}
                    autoComplete="username"
                    placeholder={copy.usernamePlaceholder}
                    onChange={(event) => setProfileUsername(event.target.value)}
                    disabled={profileSaving}
                    required
                  />
                </Field>
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="account-profile-email">
                    {copy.emailLabel}
                  </FieldLabel>
                  <Input
                    id="account-profile-email"
                    type="email"
                    value={profileEmail}
                    maxLength={200}
                    autoComplete="email"
                    placeholder={copy.emailPlaceholder}
                    onChange={(event) => setProfileEmail(event.target.value)}
                    disabled={profileSaving}
                    required
                  />
                </Field>
              </div>
              <FieldDescription>{copy.usernameDescription}</FieldDescription>

              <div className="mt-auto flex justify-start">
                <Button type="submit" disabled={!canSaveProfile}>
                  <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                    {profileSaving ? (
                      <span
                        key="profile-saving"
                        className="inline-flex items-center gap-[var(--button-content-gap)]"
                      >
                        <Spinner data-icon="inline-start" />
                        {copy.profileSaving}
                      </span>
                    ) : (
                      <span
                        key="profile-save"
                        className="inline-flex items-center gap-[var(--button-content-gap)]"
                      >
                        <RiSave3Line data-icon="inline-start" />
                        {copy.profileSave}
                      </span>
                    )}
                  </AutoTransition>
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>

        <Card className="h-full">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiLockPasswordLine className="size-4" />
              {copy.passwordTitle}
            </CardTitle>
            <CardDescription>{copy.passwordDescription}</CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col">
            <form
              className="flex h-full flex-col gap-5"
              onSubmit={handlePasswordSubmit}
            >
              <div className="grid gap-4 sm:grid-cols-2">
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="account-current-password">
                    {copy.currentPasswordLabel}
                  </FieldLabel>
                  <Input
                    id="account-current-password"
                    type="password"
                    value={currentPassword}
                    autoComplete="current-password"
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    disabled={passwordSaving}
                    required
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="account-new-password">
                    {copy.newPasswordLabel}
                  </FieldLabel>
                  <Input
                    id="account-new-password"
                    type="password"
                    value={nextPassword}
                    minLength={8}
                    autoComplete="new-password"
                    onChange={(event) => setNextPassword(event.target.value)}
                    disabled={passwordSaving}
                    required
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="account-confirm-password">
                    {copy.confirmPasswordLabel}
                  </FieldLabel>
                  <Input
                    id="account-confirm-password"
                    type="password"
                    value={confirmPassword}
                    minLength={8}
                    autoComplete="new-password"
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    disabled={passwordSaving}
                    required
                  />
                </Field>
              </div>

              <div className="mt-auto flex justify-start">
                <Button type="submit" disabled={!canSavePassword}>
                  <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                    {passwordSaving ? (
                      <span
                        key="password-saving"
                        className="inline-flex items-center gap-[var(--button-content-gap)]"
                      >
                        <Spinner data-icon="inline-start" />
                        {copy.passwordSaving}
                      </span>
                    ) : (
                      <span
                        key="password-save"
                        className="inline-flex items-center gap-[var(--button-content-gap)]"
                      >
                        <RiSave3Line data-icon="inline-start" />
                        {copy.passwordSave}
                      </span>
                    )}
                  </AutoTransition>
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>

        <Card className="h-full lg:col-span-2">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiNotification3Line className="size-4" />
              {notificationCopy.preferencesTitle}
            </CardTitle>
            <CardDescription>
              {notificationCopy.preferencesDescription}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col">
            <AutoResizer initial duration={0.28} ease={[0.22, 1, 0.36, 1]}>
              <AutoTransition
                initial={false}
                duration={0.2}
                type="fade"
                presenceMode="wait"
                transitionKey={
                  notificationPreferencesLoading ||
                  !draftNotificationPreferences
                    ? "loading"
                    : "preferences"
                }
              >
                {notificationPreferencesLoading ||
                !draftNotificationPreferences ? (
                  <div
                    key="loading"
                    className="flex h-32 items-center justify-center text-sm text-muted-foreground"
                    aria-busy="true"
                  >
                    <Spinner className="mr-2 size-4" />
                    {messages.common.loading}
                  </div>
                ) : (
                  <form
                    key="preferences"
                    className="flex h-full flex-col gap-5"
                    onSubmit={handleNotificationPreferencesSubmit}
                  >
                    <div className="grid gap-4 md:grid-cols-2">
                      <Field>
                        <FieldLabel>
                          {notificationCopy.emailNotificationsLabel}
                        </FieldLabel>
                        <div className="flex items-start gap-3">
                          <Checkbox
                            checked={draftNotificationPreferences.email}
                            disabled={notificationPreferencesSaving}
                            onCheckedChange={(checked) =>
                              updateDraftNotificationPreferences({
                                email: !!checked,
                              })
                            }
                          />
                          <FieldDescription>
                            {notificationCopy.emailNotificationsDescription}
                          </FieldDescription>
                        </div>
                      </Field>
                      <Field>
                        <FieldLabel>
                          {notificationCopy.reportsUnreadLabel}
                        </FieldLabel>
                        <div className="flex items-start gap-3">
                          <Checkbox
                            checked={
                              draftNotificationPreferences.attention
                                .reportsCreateUnread
                            }
                            disabled={notificationPreferencesSaving}
                            onCheckedChange={(checked) =>
                              updateDraftNotificationPreferences({
                                attention: { reportsCreateUnread: !!checked },
                              })
                            }
                          />
                          <FieldDescription>
                            {notificationCopy.reportsUnreadDescription}
                          </FieldDescription>
                        </div>
                      </Field>
                      <Field>
                        <FieldLabel>
                          {notificationCopy.milestonesUnreadLabel}
                        </FieldLabel>
                        <div className="flex items-start gap-3">
                          <Checkbox
                            checked={
                              draftNotificationPreferences.attention
                                .milestonesCreateUnread
                            }
                            disabled={notificationPreferencesSaving}
                            onCheckedChange={(checked) =>
                              updateDraftNotificationPreferences({
                                attention: {
                                  milestonesCreateUnread: !!checked,
                                },
                              })
                            }
                          />
                          <FieldDescription>
                            {notificationCopy.milestonesUnreadDescription}
                          </FieldDescription>
                        </div>
                      </Field>
                      <Field>
                        <FieldLabel>
                          {notificationCopy.alertsUnreadLabel}
                        </FieldLabel>
                        <div className="flex items-start gap-3">
                          <Checkbox
                            checked={
                              draftNotificationPreferences.attention
                                .alertsCreateUnread
                            }
                            disabled={notificationPreferencesSaving}
                            onCheckedChange={(checked) =>
                              updateDraftNotificationPreferences({
                                attention: { alertsCreateUnread: !!checked },
                              })
                            }
                          />
                          <FieldDescription>
                            {notificationCopy.alertsUnreadDescription}
                          </FieldDescription>
                        </div>
                      </Field>
                    </div>

                    <div className="mt-auto flex justify-start">
                      <Button
                        type="submit"
                        disabled={!canSaveNotificationPreferences}
                      >
                        <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                          {notificationPreferencesSaving ? (
                            <span
                              key="notification-preferences-saving"
                              className="inline-flex items-center gap-[var(--button-content-gap)]"
                            >
                              <Spinner data-icon="inline-start" />
                              {copy.saving}
                            </span>
                          ) : (
                            <span
                              key="notification-preferences-save"
                              className="inline-flex items-center gap-[var(--button-content-gap)]"
                            >
                              <RiSave3Line data-icon="inline-start" />
                              {copy.save}
                            </span>
                          )}
                        </AutoTransition>
                      </Button>
                    </div>
                  </form>
                )}
              </AutoTransition>
            </AutoResizer>
          </CardContent>
        </Card>

        <Card className="h-full overflow-visible lg:col-span-2">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiGlobalLine className="size-4" />
              {copy.preferredLanguageTitle}
            </CardTitle>
            <CardDescription>
              {copy.preferredLanguageDescription}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex h-full flex-col">
            <form
              className="flex h-full flex-col gap-5"
              onSubmit={handlePreferredLocaleSubmit}
            >
              <Field>
                <FieldLabel htmlFor="account-preferred-language">
                  {copy.preferredLanguageLabel}
                </FieldLabel>
                <Select
                  value={preferredLocale || "default"}
                  disabled={preferredLocaleSaving}
                  onValueChange={(value) => {
                    if (value === "default") setPreferredLocale("");
                    if (isValidLocale(value)) {
                      setPreferredLocale(value);
                    }
                  }}
                >
                  <SelectTrigger
                    id="account-preferred-language"
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="default">
                      {copy.preferredLanguageDefault}
                    </SelectItem>
                    <SelectItem value="en">
                      {copy.preferredLanguageEnglish}
                    </SelectItem>
                    <SelectItem value="zh">
                      {copy.preferredLanguageChinese}
                    </SelectItem>
                    <SelectItem value="zh-tw">
                      {copy.preferredLanguageTraditionalChinese}
                    </SelectItem>
                    <SelectItem value="ja">
                      {copy.preferredLanguageJapanese}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </Field>

              <div className="mt-auto flex justify-start">
                <Button type="submit" disabled={!canSavePreferredLocale}>
                  <AutoTransition className="inline-flex items-center gap-[var(--button-content-gap)]">
                    {preferredLocaleSaving ? (
                      <span
                        key="preferred-locale-saving"
                        className="inline-flex items-center gap-[var(--button-content-gap)]"
                      >
                        <Spinner data-icon="inline-start" />
                        {copy.saving}
                      </span>
                    ) : (
                      <span
                        key="preferred-locale-save"
                        className="inline-flex items-center gap-[var(--button-content-gap)]"
                      >
                        <RiSave3Line data-icon="inline-start" />
                        {copy.save}
                      </span>
                    )}
                  </AutoTransition>
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>

        <Card className="h-full overflow-visible lg:col-span-2">
          <CardHeader>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="space-y-1">
                <CardTitle className="inline-flex items-center gap-2">
                  <RiGlobalLine className="size-4" />
                  {copy.timeZoneTitle}
                </CardTitle>
                <CardDescription>{copy.timeZoneDescription}</CardDescription>
              </div>
              <Badge variant="outline">{sourceLabel}</Badge>
            </div>
          </CardHeader>
          <CardContent className="flex h-full flex-col">
            <form
              className="flex h-full flex-col gap-5"
              onSubmit={handleTimeZoneSubmit}
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-none border border-border p-3">
                  <div className="mb-1 flex items-center gap-2 text-xs font-medium">
                    <RiGlobalLine className="size-4 text-muted-foreground" />
                    {copy.activeTimeZone}
                  </div>
                  <div className="text-sm">{activeTimeZoneLabel}</div>
                </div>
                <div className="rounded-none border border-border p-3">
                  <div className="mb-1 flex items-center gap-2 text-xs font-medium">
                    <RiComputerLine className="size-4 text-muted-foreground" />
                    {copy.browserTimeZone}
                  </div>
                  <div className="text-sm">{browserTimeZoneLabel}</div>
                </div>
              </div>

              <Field>
                <FieldLabel htmlFor="account-timezone-mode">
                  {copy.preferenceLabel}
                </FieldLabel>
                <Select
                  value={mode}
                  onValueChange={(value) => {
                    if (value === "browser" || value === "custom") {
                      setMode(value);
                    }
                  }}
                >
                  <SelectTrigger id="account-timezone-mode" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="browser">{copy.useBrowser}</SelectItem>
                    <SelectItem value="custom">{copy.useCustom}</SelectItem>
                  </SelectContent>
                </Select>
                <FieldDescription>
                  {copy.preferenceDescription}
                </FieldDescription>
              </Field>

              <Field>
                <FieldLabel htmlFor="account-timezone-select">
                  {copy.customTimeZoneLabel}
                </FieldLabel>
                <AutoResizer initial duration={0.24} ease={[0.22, 1, 0.36, 1]}>
                  <AutoTransition
                    initial={false}
                    duration={0.18}
                    type="fade"
                    presenceMode="wait"
                    transitionKey={mode}
                  >
                    <FieldContent key={mode}>
                      <Select
                        value={selectedCustomTimeZone}
                        disabled={mode === "browser"}
                        onValueChange={(value) => {
                          setCustomTimeZone(value);
                          if (mode !== "custom") setMode("custom");
                        }}
                      >
                        <SelectTrigger
                          id="account-timezone-select"
                          className="w-full"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="max-h-80">
                          {timeZoneOptions.map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                              {option.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <FieldDescription>
                        {copy.customTimeZoneDescription}
                      </FieldDescription>
                    </FieldContent>
                  </AutoTransition>
                </AutoResizer>
              </Field>

              <div className="mt-auto flex justify-start">
                <Button type="submit" disabled={!canSave}>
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
              </div>
            </form>
          </CardContent>
        </Card>

        <Card className="h-full overflow-visible lg:col-span-2">
          <CardHeader>
            <CardTitle className="inline-flex items-center gap-2">
              <RiKey2Line className="size-4" />
              {passkeyCopy.title}
            </CardTitle>
            <CardDescription>{passkeyCopy.description}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {!passkeySupported ? (
              <p className="text-sm text-muted-foreground">
                {passkeyCopy.unsupported}
              </p>
            ) : (
              <div className="flex flex-col gap-3 sm:flex-row">
                <Input
                  value={passkeyLabel}
                  onChange={(event) => setPasskeyLabel(event.target.value)}
                  placeholder={passkeyCopy.labelPlaceholder}
                  disabled={passkeyRegistering}
                  maxLength={80}
                />
                <Button
                  type="button"
                  disabled={passkeyRegistering}
                  onClick={async () => {
                    setPasskeyRegistering(true);
                    try {
                      const result = await registerPasskey(
                        passkeyLabel.trim() || "Passkey",
                      );
                      if (!result.ok) {
                        toast.error(result.message || passkeyCopy.addFailed);
                        return;
                      }
                      setPasskeyLabel("");
                      toast.success(passkeyCopy.added);
                      await passkeysQuery.refetch();
                    } catch (error) {
                      toast.error(
                        error instanceof Error
                          ? error.message
                          : passkeyCopy.addFailed,
                      );
                    } finally {
                      setPasskeyRegistering(false);
                    }
                  }}
                >
                  {passkeyRegistering ? (
                    <>
                      <Spinner data-icon="inline-start" />
                      {passkeyCopy.adding}
                    </>
                  ) : (
                    <>
                      <RiKey2Line data-icon="inline-start" />
                      {passkeyCopy.addButton}
                    </>
                  )}
                </Button>
              </div>
            )}

            <div className="divide-y divide-border rounded-none border border-border">
              {(passkeysQuery.data ?? []).length === 0 ? (
                <div className="p-3 text-sm text-muted-foreground">
                  {passkeyCopy.empty}
                </div>
              ) : (
                (passkeysQuery.data ?? []).map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 p-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="truncate text-sm font-medium">
                        {item.label}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {passkeyCopy.lastUsed}:{" "}
                        {item.lastUsedAt
                          ? new Date(item.lastUsedAt * 1000).toLocaleString(
                              intlLocale(locale),
                            )
                          : passkeyCopy.neverUsed}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={passkeyDeletingId === item.id}
                      onClick={async () => {
                        setPasskeyDeletingId(item.id);
                        try {
                          const res = await fetch(
                            `/api/private/passkey/${encodeURIComponent(item.id)}`,
                            {
                              method: "DELETE",
                              credentials: "include",
                            },
                          );
                          if (!res.ok) {
                            toast.error(passkeyCopy.deleteFailed);
                            return;
                          }
                          toast.success(passkeyCopy.deleted);
                          await passkeysQuery.refetch();
                        } catch {
                          toast.error(passkeyCopy.deleteFailed);
                        } finally {
                          setPasskeyDeletingId(null);
                        }
                      }}
                    >
                      <RiDeleteBinLine data-icon="inline-start" />
                      {passkeyCopy.deleteButton}
                    </Button>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
