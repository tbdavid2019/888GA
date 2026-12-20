import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export function SettingsSection({
  id,
  title,
  description,
  children,
  danger = false,
}: {
  id: string;
  title: string;
  description: string;
  children: ReactNode;
  danger?: boolean;
}) {
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "space-y-4",
        danger && "border border-destructive/20 bg-destructive/[0.02] p-4",
      )}
    >
      <div className="space-y-1 border-b pb-3">
        <h2
          id={id}
          className={cn(
            "text-base font-semibold",
            danger && "text-destructive",
          )}
        >
          {title}
        </h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">{children}</div>
    </section>
  );
}
