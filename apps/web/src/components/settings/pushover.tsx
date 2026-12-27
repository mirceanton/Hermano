import type { SettingsResponse } from "@hermano/shared"
import { useEffect, useState } from "react"
import { LockedCaption, NO_SECRET_INPUT, SecretField, secretPatch, SettingsSection, useSettingsForm } from "@/components/settings/form"

export function PushoverSection({ pushover }: { pushover: SettingsResponse["pushover"] }) {
  const { apiTokenLocked, userKeyLocked } = pushover
  const { value: savedNotify, locked: notifyLocked } = pushover.notifyOnCompleted
  const form = useSettingsForm()
  const [apiToken, setApiToken] = useState(NO_SECRET_INPUT)
  const [userKey, setUserKey] = useState(NO_SECRET_INPUT)
  const [notifyOnCompleted, setNotifyOnCompleted] = useState(savedNotify)
  useEffect(() => setNotifyOnCompleted(savedNotify), [savedNotify])

  function handleSubmit() {
    const token = apiTokenLocked ? undefined : secretPatch(apiToken)
    const key = userKeyLocked ? undefined : secretPatch(userKey)
    form.save(
      {
        ...(token !== undefined && { pushoverApiToken: token }),
        ...(key !== undefined && { pushoverUserKey: key }),
        ...(!notifyLocked && { pushoverNotifyOnCompleted: notifyOnCompleted }),
      },
      () => {
        setApiToken(NO_SECRET_INPUT)
        setUserKey(NO_SECRET_INPUT)
      },
    )
  }

  return (
    <SettingsSection
      title="Pushover"
      description="Tells you when the agent needs you, when an alert matches no rule, when a run fails, or when a fixed alert fires again. Leave both fields empty to turn it off."
      form={form}
      locked={apiTokenLocked && userKeyLocked && notifyLocked}
      onSubmit={handleSubmit}
    >
      <SecretField
        label="API token"
        isSet={pushover.apiTokenSet}
        lockedBy={apiTokenLocked ? "HERMANO_PUSHOVER_API_TOKEN" : undefined}
        input={apiToken}
        onChange={(input) => {
          setApiToken(input)
          form.changed()
        }}
      />
      <SecretField
        label="User key"
        isSet={pushover.userKeySet}
        lockedBy={userKeyLocked ? "HERMANO_PUSHOVER_USER_KEY" : undefined}
        input={userKey}
        onChange={(input) => {
          setUserKey(input)
          form.changed()
        }}
      />
      <div>
        <label className="flex items-center gap-2 max-md:min-h-11">
          <input
            type="checkbox"
            checked={notifyOnCompleted}
            disabled={notifyLocked}
            onChange={(e) => {
              setNotifyOnCompleted(e.target.checked)
              form.changed()
            }}
          />
          Notify me when the agent successfully fixes an alert
        </label>
        {notifyLocked && <LockedCaption envVar="HERMANO_PUSHOVER_NOTIFY_ON_COMPLETED" />}
      </div>
    </SettingsSection>
  )
}
