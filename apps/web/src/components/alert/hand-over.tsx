import type { ManualRoute } from "@hermano/shared"
import { useId, useState, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { OptionRow } from "@/components/ui/option-row"
import type { DelegateOptions } from "@/lib/api"
import { useProfiles } from "@/lib/queries"
import { YOLO_WARNING } from "@/lib/yolo"

/** Hands an alert to the agent, with a choice of the profile and of whether it has to ask. */
export function HandOver({ route, submitLabel, pending, onSubmit, extra }: {
  route: ManualRoute
  submitLabel: string
  pending: boolean
  onSubmit: (options: DelegateOptions) => void
  /** Put next to the button. */
  extra?: ReactNode
}) {
  const { data, error } = useProfiles()
  const name = useId()
  const [yolo, setYolo] = useState(false)
  // Null = what the server picks, also when that changes while the page is open.
  const [chosen, setChosen] = useState<string | null>(null)
  const profiles = data?.profiles ?? []
  const { rule } = route
  // A rule can name a profile that has since been removed from the config file, and there may be no default one.
  const unavailable = !profiles.some((profile) => profile.name === route.profile)
  const suggested = chosen === null || chosen === route.profile
  const missing = data !== undefined && unavailable && suggested

  let hint = "No rule matches this alert."
  if (missing) hint = "Not usable: the run will fail. Choose a profile from the config file."
  else if (rule && suggested) hint = `From the rule “${rule.name}”${rule.enabled ? "" : " (turned off)"}, with its other settings except automatic approval.`
  else if (rule) hint = `Without the settings of the rule “${rule.name}”.`

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit({ yolo, ...(!suggested && { profile: chosen }) })
      }}
    >
      <fieldset disabled={pending} aria-describedby={`${name}-hint`}>
        <legend className="mb-1.5 font-semibold">Who should look into it?</legend>
        <div className="flex flex-col gap-1.5">
          {unavailable && (
            <OptionRow type="radio" name={name} checked={suggested} onChange={() => setChosen(null)}>
              {route.profile ?? "No profile"}
              {data && route.profile != null && <span className="text-muted-foreground">, not in the config file</span>}
            </OptionRow>
          )}
          {profiles.map((profile) => (
            <OptionRow
              key={profile.name}
              type="radio"
              name={name}
              checked={suggested ? profile.name === route.profile : profile.name === chosen}
              onChange={() => setChosen(profile.name === route.profile ? null : profile.name)}
            >
              <span className="font-semibold">{profile.name}</span>
              <span className="text-muted-foreground">, {profile.model}</span>
            </OptionRow>
          ))}
        </div>
        <p id={`${name}-hint`} className={`mt-1.5 text-[13px] ${missing ? "text-destructive" : "text-muted-foreground"}`}>
          {hint}
        </p>
        {error && (
          <p role="alert" className="mt-1.5 text-[13px] text-destructive">
            The profiles couldn't be loaded: {error.message}
          </p>
        )}
        <label className="mt-3 flex items-start gap-2.5">
          <input type="checkbox" checked={yolo} onChange={(e) => setYolo(e.target.checked)} className="mt-0.5" />
          <span>
            Approve its tool calls automatically
            <span className="block max-w-[70ch] text-[13px] text-muted-foreground">Questions still come to you. {YOLO_WARNING}</span>
          </span>
        </label>
      </fieldset>
      <div className="mt-3.5 flex flex-wrap items-center gap-2.5">
        <Button type="submit" disabled={pending}>
          {submitLabel}
        </Button>
        {extra}
      </div>
    </form>
  )
}
