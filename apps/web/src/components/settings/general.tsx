import type { SettingsResponse } from "@hermano/shared"
import { useEffect, useState } from "react"
import { Field, SettingsSection, useSettingsForm } from "@/components/settings/form"

export function GeneralSection({ general }: { general: SettingsResponse["general"] }) {
  const { value, locked } = general.publicUrl
  const form = useSettingsForm()
  const [publicUrl, setPublicUrl] = useState(value)
  useEffect(() => setPublicUrl(value), [value])

  return (
    <SettingsSection
      title="General"
      description="Where Hermano itself is reachable. Used to build links back into the dashboard."
      form={form}
      locked={locked}
      onSubmit={() => form.save({ publicUrl: publicUrl.trim() || null })}
    >
      <Field
        label="Public URL"
        type="url"
        lockedBy={locked ? "HERMANO_PUBLIC_URL" : undefined}
        value={publicUrl}
        onChange={(url) => {
          setPublicUrl(url)
          form.changed()
        }}
        placeholder="https://hermano.example.com"
        caption={
          <>
            Used for the “View in Hermano” link in Pushover notifications, and as the default for the OIDC redirect. If empty, this server's own address{" "}
            <code className="text-xs break-words text-foreground">http://127.0.0.1:&lt;port&gt;</code>, which only works on the server itself.
          </>
        }
      />
    </SettingsSection>
  )
}
