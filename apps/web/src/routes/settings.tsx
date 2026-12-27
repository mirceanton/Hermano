import { PageHeader } from "@/components/page-header"
import { GeneralSection } from "@/components/settings/general"
import { MessageTemplateSection } from "@/components/settings/message-template"
import { PushoverSection } from "@/components/settings/pushover"
import { SingleSignOnSection } from "@/components/settings/single-sign-on"
import { TimeLimitsSection } from "@/components/settings/time-limits"
import { Skeleton } from "@/components/ui/skeleton"
import { useSettings } from "@/lib/queries"

export function SettingsPage() {
  const { data: settings, isPending, error } = useSettings()

  return (
    <div>
      <PageHeader title="Settings" />
      {isPending && (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-52" />
          <Skeleton className="h-52" />
          <Skeleton className="h-96" />
        </div>
      )}
      {error && !settings && (
        <p role="alert" className="text-critical">
          Couldn't load the settings: {error.message}
        </p>
      )}
      {settings && (
        <div className="flex flex-col gap-3">
          <GeneralSection general={settings.general} />
          <TimeLimitsSection agent={settings.agent} />
          <MessageTemplateSection messageTemplate={settings.messageTemplate} />
          <PushoverSection pushover={settings.pushover} />
          <SingleSignOnSection oidc={settings.oidc} />
        </div>
      )}
    </div>
  )
}
